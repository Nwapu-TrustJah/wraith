import { prisma } from "../db";
import { createHash } from "crypto";
import type { ExpoPushMessage, ExpoPushTicket, Network } from "./types";
import { redactMessage, toRedacted, type RedactedPushTicket } from "./redact";
import { Prisma } from "@prisma/client";

// Token stored as SHA-256 hex, matching the access-token pattern elsewhere.
// We never store the raw token here; the raw token lives in PushToken only.
function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export type StoredPushTicket = {
  id: number;
  network: Network;
  ticketId: string | null;
  message: Record<string, unknown>;
  status: string;
  details: Record<string, unknown> | null;
  createdAt: Date;
  receiptAt: Date | null;
  receipt: Record<string, unknown> | null;
  tokenLabel: string | null;
};

/**
 * Persist one ticket (and its owning token reference) for audit/receipt polling.
 *
 * Returns the created row plus the token hash so callers can redact on read.
 */
export async function storeTicket(
  network: Network,
  message: ExpoPushMessage,
  ticket: ExpoPushTicket,
  tokenLabel?: string | null,
): Promise<{ row: StoredPushTicket; tokenHash: string; tokenLabel: string | null }> {
  const hash = tokenHash(message.to);
  const details: Record<string, unknown> | null =
    ticket.details && typeof ticket.details === "object"
      ? { ...(ticket.details as Record<string, unknown>) }
      : null;

  const row = await prisma.pushTicket.create({
    data: {
      network,
      ticketId: ticket.id ?? null,
      tokenHash: hash,
      message: message as unknown as Prisma.InputJsonValue,
      status: ticket.status,
      details: details
        ? (details as Prisma.InputJsonValue)
        : Prisma.JsonNull,
      receipt: Prisma.JsonNull,
    },
  });

  return {
    row: {
      id: row.id,
      network: row.network as Network,
      ticketId: row.ticketId,
      message: row.message as Record<string, unknown>,
      status: row.status,
      details: row.details as Record<string, unknown> | null,
      createdAt: row.createdAt,
      receiptAt: row.receiptAt,
      receipt: row.receipt as Record<string, unknown> | null,
      tokenLabel: tokenLabel ?? null,
    },
    tokenHash: hash,
    tokenLabel: tokenLabel ?? null,
  };
}

/**
 * Mark one ticket as having a receipt (polled later), storing the receipt JSON.
 */
export async function recordReceipt(
  ticketId: number,
  receipt: Record<string, unknown>,
): Promise<void> {
  await prisma.pushTicket.update({
    where: { id: ticketId },
    data: {
      receiptAt: new Date(),
      receipt: receipt as Prisma.InputJsonValue,
    },
  });
}

/**
 * On a DeviceNotRegistered receipt, mark the owning token inactive so the
 * sender will skip it and the scheduler will eventually delete it.
 */
export async function markTokenDeadByReceipt(ticketId: number): Promise<void> {
  const ticket = await prisma.pushTicket.findUnique({ where: { id: ticketId } });
  if (!ticket || !ticket.tokenHash) return;

  await prisma.pushToken.updateMany({
    where: {
      network: ticket.network as Network,
      token: ticket.tokenHash,
    },
    data: { active: false },
  });
}

/**
 * List push tickets for audit, with redaction applied.
 */
export async function listTickets(
  network: Network,
  limit = 50,
  offset = 0,
): Promise<RedactedPushTicket[]> {
  const rows = await prisma.pushTicket.findMany({
    where: { network },
    orderBy: { createdAt: "desc" },
    take: limit,
    skip: offset,
  });

  // Build a lookup of raw token → label by hashing each active token.
  const tokens = await prisma.pushToken.findMany({
    where: { network, active: true },
    select: { token: true, label: true },
  });

  const tokenByHash = new Map<string, string | null>();
  for (const t of tokens) {
    const h = createHash("sha256").update(t.token).digest("hex");
    tokenByHash.set(h, t.label ?? null);
  }

  return rows.map((row) =>
    toRedacted(
      {
        id: row.id,
        network: row.network as Network,
        ticketId: row.ticketId,
        message: row.message as Record<string, unknown>,
        status: row.status,
        details: row.details as Record<string, unknown> | null,
        createdAt: row.createdAt,
        receiptAt: row.receiptAt,
        receipt: row.receipt as Record<string, unknown> | null,
        tokenLabel: tokenByHash.get(row.tokenHash) ?? null,
      },
      row.tokenHash,
    ),
  );
}
