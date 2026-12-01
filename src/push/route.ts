import { Router, Request, Response, NextFunction } from "express";
import { prisma } from "../db";
import { ExpoPushMessage } from "./types";
import { ExpoClient } from "./expoClient";
import { chunkMessages } from "./rateLimiter";
import { checkBatchSize } from "./rateLimiter";
import { sendBatch } from "./index";
import { listTickets } from "./store";
import { requestNetwork } from "../middleware/network";
import { z } from "zod";
import type { Network } from "../network";

/**
 * The push admin surface.
 *
 * Mounted by `createOpsRouter` (src/api/ops.ts) as `/ops/push`, behind the ops
 * router's own `OPS_TOKEN` gate. Authentication is deliberately *not* repeated
 * here: one gate guards the operator surface, and a second copy of the
 * constant-time comparison would be one more place for it to drift. This
 * router is never mounted with `cors()` — /ops is an operator surface, not a
 * browser API.
 */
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
   * reached through the ops router's OPS_TOKEN gate only.
   */
  router.get(
    "/tickets",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const limit = Math.min(
          parseInt(String(req.query.limit ?? "50"), 10) || 50,
          200,
        );
        const offset = parseInt(String(req.query.offset ?? "0"), 10) || 0;

        const net = requestNetwork(req);
        const tickets = await listTickets(net, limit, offset);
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
