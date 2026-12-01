import { prisma } from "../db";
import type { Network } from "../network";
import { createHash } from "crypto";
import { ExpoClient } from "./expoClient";
import { ExpoPushMessage, ExpoPushTicket } from "./types";
import { chunkMessages, checkBatchSize } from "./rateLimiter";
import { storeTicket, recordReceipt } from "./store";

/** Default send configuration. */
const DEFAULT_CONFIG = {
  batchSize: 100, // Expo hard cap
  concurrency: 4, // fan-out limit; kept small to respect Expo's per-second project cap
};

export interface SendResult {
  ok: boolean;
  /** The Expo ticket returned for this message. */
  ticket: ExpoPushTicket;
  /** Index of the message within the original send set. */
  index: number;
  /** When the send did not succeed: a short description. */
  error?: string;
}

/**
 * Send a set of push messages through the Expo push endpoint, storing one
 * PushTicket row per message so receipts can be polled later.
 *
 * `client` is the ExpoClient that does the actual HTTP work. `messages` is the
 * canonical message array (already chunked by the caller via chunkMessages).
 * `chunks` are the same array split into up-to-100-message HTTP requests.
 *
 * Returns one SendResult per message, in the same order as `messages`.
 */
export async function sendBatch(
  client: ExpoClient,
  messages: ExpoPushMessage[],
  chunks: ExpoPushMessage[][],
): Promise<SendResult[]> {
  const results: SendResult[] = [];

  // Send each chunk as one HTTP request. Expo returns one ticket per message
  // in the same order as the request body.
  for (const chunk of chunks) {
    const chunkMessages = chunk;
    const tickets = await client.sendBatch(chunkMessages);

    // Write one PushTicket row per message so we can poll receipts later.
    for (let i = 0; i < chunkMessages.length; i++) {
      const message = chunkMessages[i];
      const ticket = tickets[i];
      const network: Network = (message as unknown as { network?: Network }).network ?? "testnet";

      const stored = await storeTicket(
        network,
        message,
        ticket,
        undefined,
      );

      results.push({
        ok: ticket.status === "ok",
        ticket,
        index: results.length,
        error: ticket.status === "error" && ticket.details?.error ? ticket.details.error : undefined,
      });

      // If the ticket said DeviceNotRegistered, mark that token dead so it is
      // skipped on future sends and eventually physically deleted by the
      // scheduler.
      if (ticket.status === "error" && ticket.details?.error === "DeviceNotRegistered") {
        await prisma.pushToken.updateMany({
          where: {
            network,
            token: stored.tokenHash, // tokenHash is SHA-256 hex; matches the stored unique on PushToken
          },
          data: { active: false },
        });
      }
    }
  }

  return results;
}
