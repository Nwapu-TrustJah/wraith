import { Router, Request, Response, NextFunction } from "express";
import { timingSafeEqual } from "crypto";
import { prisma } from "../db";
import { createHash } from "crypto";
import { ExpoPushMessage, ExpoPushTicket } from "./types";
import { ExpoClient } from "./expoClient";
import { chunkMessages } from "./rateLimiter";
import { checkBatchSize } from "./rateLimiter";
import { sendBatch } from "./index";
import { listTickets } from "./store";
import { z } from "zod";
import type { Network } from "../network";

const OPS_TOKEN_HEADER = "authorization";
const OPS_TOKEN_PROGRAM = /^Bearer +(\S+)$/i;

/** Same auth shape as other OPS endpoints: an OPS_TOKEN env var, compared in
 * constant time with a length guard so a missing/empty token cannot leak timing. */
export function requireOpsToken(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers[OPS_TOKEN_HEADER];
  if (typeof header !== "string") {
    res.status(401).json({ error: "missing authorization header" });
    return;
  }
  const match = OPS_TOKEN_PROGRAM.exec(header.trim());
  if (!match) {
    res.status(401).json({ error: "malformed authorization header" });
    return;
  }
  const presented = match[1];

  const expected = process.env.OPS_TOKEN;
  if (expected === undefined || expected === "") {
    res.status(500).json({ error: "ops token not configured" });
    return;
  }

  if (presented.length !== expected.length) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  const ok = timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(presented, "utf8"));
  if (!ok) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  next();
}

export const pushMessageSchema = z.object({
  to: z.string().trim().min(1),
  title: z.string().optional(),
  body: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  sound: z.enum(["default"]).nullable().optional(),
  badge: z.number().int().min(0).optional(),
  channelId: z.string().optional(),
  priority: z.enum(["default", "high"]).optional(),
  ttl: z.number().int().min(0).max(2419200).optional(),
});

export type PushMessageInput = z.infer<typeof pushMessageSchema>;

export function createPushRouter(): Router {
  const router = Router();

  // ── POST / (relative to the mount path, i.e. /ops/push) ───────────────────
  /**
   * Enqueue one or more push messages for sending to Expo.
   *
   * Body: an object or array matching PushMessageInput (to is required).
   *
   * Response 202:
   *   { ok: true, queued: number, tickets: [...] }
   */
  router.post(
    "/",
    requireOpsToken,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = req.body;
        let messages: PushMessageInput[];

        if (Array.isArray(input)) {
          // Validate each item in the array.
          messages = input;
          for (let i = 0; i < messages.length; i++) {
            const s = pushMessageSchema.safeParse(messages[i]);
            if (!s.success) {
              res.status(400).json({ error: s.error.issues[0]?.message ?? "invalid message at index " + i });
              return;
            }
          }
        } else {
          const parsed = pushMessageSchema.safeParse(input);
          if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0]?.message ?? "invalid body" });
            return;
          }
          messages = [input];
        }

        const rateCheck = checkBatchSize(messages.map((m) => ({ length: 1 })));
        if (!rateCheck.ok) {
          res.status(400).json({ error: rateCheck.reason });
          return;
        }

        const body: ExpoPushMessage[] = messages as unknown as ExpoPushMessage[];
        const client = new ExpoClient();
        const results = await sendBatch(client, messages, chunkMessages(messages));

        res.status(202).json({
          ok: true,
          queued: messages.length,
          tickets: results,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // ── GET /tickets ───────────────────────────────────────────────────────────
  /**
   * List recent push tickets (audit), with tokens redacted.
   *
   * Query params:
   *   limit  — page size (default 50, max 200)
   *   offset — pagination offset
   *
   * Response 200:
   *   { tickets: [...], limit, offset }
   *
   * Note: this route is *not* cors()-mounted. OPS routes are admin-only and
   * reached through the OPS_TOKEN gate only.
   */
  router.get(
    "/tickets",
    requireOpsToken,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const limit = Math.min(
          parseInt(String(req.query.limit ?? "50"), 10) || 50,
          200,
        );
        const offset = parseInt(String(req.query.offset ?? "0"), 10) || 0;

        const net = req.network ?? "testnet";
        const tickets = await listTickets(net as Network, limit, offset);
        res.json({ tickets, limit, offset });
      } catch (err) {
        next(err);
      }
    },
  );

  // ── DELETE /tokens/:tokenHash ───────────────────────────────────────────────
  /**
   * Mark a push token as inactive (delete-like soft delete).
   *
   * Path param `:tokenHash` is the SHA-256 hex of the raw Expo push token.
   */
  router.delete(
    "/tokens/:tokenHash",
    requireOpsToken,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { tokenHash } = req.params;
        if (!tokenHash || typeof tokenHash !== "string") {
          res.status(400).json({ error: "tokenHash is required" });
          return;
        }
        if (!/^[0-9a-f]{64}$/i.test(tokenHash)) {
          res.status(400).json({ error: "tokenHash must be a 64-char hex string" });
          return;
        }

        // Find any ticket whose stored tokenHash matches, then mark the
        // associated PushToken inactive.
        const tickets = await prisma.pushTicket.findMany({
          where: { tokenHash },
          select: { network: true, id: true },
        } as Parameters<typeof prisma.pushTicket.findMany>[0]);
        if (tickets.length === 0) {
          res.status(404).json({ error: "token not found" });
          return;
        }
        const network = tickets[0].network as Network;
        for (const t of tickets) {
          await prisma.pushToken.updateMany({
            where: { network, token: tokenHash },
            data: { active: false },
          });
        }
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
