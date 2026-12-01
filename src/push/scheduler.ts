import { prisma } from "../db";
import { createHash } from "crypto";
import type { ExpoPushMessage, ExpoPushTicket, Network } from "./types";
import { Prisma } from "@prisma/client";
import { ExpoClient } from "./expoClient";
import { listTickets, markTokenDeadByReceipt, recordReceipt } from "./store";

/**
 * Polls Expo push receipts for outstanding tickets and prunes dead tokens.
 *
 * This is the slow path: tickets themselves catch most DeviceNotRegistered
 * errors at send time. The receipt poller catches the slower case where Expo
 * accepted the ticket but the underlying APNs/FCM later reported the device
 * unsubscribed.
 *
 * One scheduled pass:
 *   1. Fetch tickets whose receipt is still null and that are older than
 *      RECEIPT_POLL_DELAY_MS.
 *   2. For each such ticket, fetch its receipt from Expo.
 *   3. On DeviceNotRegistered, mark the owning token inactive.
 */

const RECEIPT_POLL_DELAY_MS = 15 * 60 * 1000; // 15 minutes, per Expo docs
const POLL_BATCH = 100;

/** In-process scheduler handle; callers can call stop() to cancel. */
export type PushScheduler = {
  start: () => void;
  stop: () => void;
};

/**
 * Build a receipt polling scheduler.
 *
 * `sendBatch` is the Expo receipt-fetch function. We pass the full ExpoClient
 * so the scheduler can call getReceipts through the same HTTP client the sender
 * uses.
 */
export function createReceiptScheduler(
  expoClient: ExpoClient,
  pollIntervalMs = 5 * 60 * 1000,
): PushScheduler {
  let handle: ReturnType<typeof setInterval> | null = null;

  const tick = async () => {
    await pollOutstandingReceipts(expoClient);
  };

  return {
    start() {
      if (handle) return;
      handle = setInterval(tick, pollIntervalMs);
      // Run once immediately so a freshly started process does not wait a full
      // interval before the first receipt sweep.
      void tick();
    },
    stop() {
      if (handle) {
        clearInterval(handle);
        handle = null;
      }
    },
  };
}

async function pollOutstandingReceipts(expoClient: ExpoClient) {
  const overdue = await prisma.pushTicket.findMany({
    where: {
      receipt: { equals: Prisma.JsonNull },
      createdAt: { lt: new Date(Date.now() - RECEIPT_POLL_DELAY_MS) },
    },
    take: POLL_BATCH,
    orderBy: { createdAt: "asc" },
    select: { id: true, network: true, ticketId: true },
  });

  if (overdue.length === 0) return;

  // Group by network.
  const byNetwork = new Map<Network, Array<{ id: number; ticketId: string }>>();
  for (const t of overdue) {
    if (!t.ticketId) continue;
    const list = byNetwork.get(t.network as Network) ?? [];
    list.push({ id: t.id, ticketId: t.ticketId });
    byNetwork.set(t.network as Network, list);
  }

  for (const [, tickets] of byNetwork) {
    if (tickets.length === 0) continue;
    try {
      // Expo's receipts endpoint expects { ids: [...] }.
      const result = await expoClient.getReceipts(tickets.map((t) => t.ticketId));
      const data = result as { data?: Record<string, { status: string; details?: { error?: string; expoPushToken?: string } }> };
      if (!data?.data || typeof data.data !== "object") continue;

      for (const key of Object.keys(data.data)) {
        const receipt = data.data[key as keyof typeof data.data];
        if (!receipt || typeof receipt !== "object") continue;
        const ticketRow = tickets.find((t) => t.ticketId === key);
        if (!ticketRow) continue;
        if (receipt.status === "error" && receipt.details?.error === "DeviceNotRegistered") {
          await markTokenDeadByReceipt(ticketRow.id);
        }
        await recordReceipt(ticketRow.id, receipt as Record<string, unknown>);
      }
    } catch (err) {
      console.error("[push/scheduler] receipt polling failed:", err);
    }
  }
}
