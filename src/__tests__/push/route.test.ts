import { describe, it, expect, jest, beforeEach, afterEach } from "@jest/globals";
import express from "express";
import request from "supertest";
import { createPushRouter, requireOpsToken, pushMessageSchema } from "../../push/route";

// Mock DB for route tests.
jest.mock("../../db", () => ({
  prisma: {
    pushTicket: {
      findMany: jest.fn().mockResolvedValue([] as never),
      create: jest.fn(),
      update: jest.fn(),
    },
    pushToken: {
      findUnique: jest.fn().mockResolvedValue(null as never),
      findMany: jest.fn().mockResolvedValue([] as never),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));

// Mock sendBatch so the route tests don't make real HTTP requests.
jest.mock("../../push/index", () => ({
  sendBatch: jest.fn().mockResolvedValue([
    { ok: true, ticket: { status: "ok", id: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" }, index: 0 },
  ] as never),
}));

const { prisma: mockPrisma } = require("../../db");
const { sendBatch: mockSendBatch } = require("../../push/index");

import type { SendResult } from "../../push/index";

describe("requireOpsToken", () => {
  const makeReq = (headers: Record<string, string | undefined> = {}) => ({
    headers,
  } as unknown as express.Request);

  const makeRes = () => {
    const res: express.Response = {
      status: jest.fn((code: number) => res),
      json: jest.fn((body: unknown) => res),
    } as unknown as express.Response;
    return res;
  };

  const next = jest.fn() as unknown as express.NextFunction;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.OPS_TOKEN = "test-token-123";
  });

  afterEach(() => {
    delete process.env.OPS_TOKEN;
  });

  it("calls next when the token matches", () => {
    requireOpsToken(makeReq({ authorization: "Bearer test-token-123" }), makeRes(), next);
    expect(next).toHaveBeenCalled();
    expect(makeRes().status).not.toHaveBeenCalled();
  });

  it("rejects when the authorization header is missing", () => {
    const res = makeRes();
    requireOpsToken(makeReq({}), res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: "missing authorization header" });
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects when the header is malformed", () => {
    const res = makeRes();
    requireOpsToken(makeReq({ authorization: "Basic abc" }), res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: "malformed authorization header" });
  });

  it("rejects with 500 when OPS_TOKEN is not configured", () => {
    delete process.env.OPS_TOKEN;
    const res = makeRes();
    requireOpsToken(makeReq({ authorization: "Bearer anything" }), res, next);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: "ops token not configured" });
  });

  it("rejects with 401 when the token length differs (timing-safe)", () => {
    const res = makeRes();
    requireOpsToken(makeReq({ authorization: "Bearer wrong-length" }), res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: "unauthorized" });
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects with 401 when the token does not match", () => {
    const res = makeRes();
    requireOpsToken(makeReq({ authorization: "Bearer wrong-token" }), res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: "unauthorized" });
    expect(next).not.toHaveBeenCalled();
  });
});

describe("pushMessageSchema", () => {
  it("accepts a valid message", () => {
    expect(pushMessageSchema.safeParse({ to: "ExponentPushToken[abc]" }).success).toBe(true);
  });

  it("accepts a message with optional fields", () => {
    expect(pushMessageSchema.safeParse({
      to: "ExponentPushToken[abc]",
      title: "Hi",
      body: "hello",
      data: { x: 1 },
      sound: "default",
      badge: 0,
      channelId: "ch1",
      priority: "high",
      ttl: 3600,
    }).success).toBe(true);
  });

  it("rejects when to is missing", () => {
    expect(pushMessageSchema.safeParse({ title: "Hi" }).success).toBe(false);
  });

  it("rejects when to is empty", () => {
    expect(pushMessageSchema.safeParse({ to: "   " }).success).toBe(false);
  });

  it("rejects an invalid sound value", () => {
    expect(pushMessageSchema.safeParse({ to: "t", sound: "bell" }).success).toBe(false);
  });

  it("rejects a negative badge", () => {
    expect(pushMessageSchema.safeParse({ to: "t", badge: -1 }).success).toBe(false);
  });

  it("rejects a ttl above 2419200 (28 days)", () => {
    expect(pushMessageSchema.safeParse({ to: "t", ttl: 2_419_201 }).success).toBe(false);
  });

  it("accepts a null sound", () => {
    expect(pushMessageSchema.safeParse({ to: "t", sound: null }).success).toBe(true);
  });

  it("accepts an empty data object", () => {
    expect(pushMessageSchema.safeParse({ to: "t", data: {} }).success).toBe(true);
  });
});

describe("createPushRouter (HTTP)", () => {
  let app: express.Application;

  beforeEach(() => {
    process.env.OPS_TOKEN = "test-token-123";
    jest.clearAllMocks();
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([]);
    (mockSendBatch as any).mockResolvedValue([
      { ok: true, ticket: { status: "ok", id: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" }, index: 0 },
    ]);
    app = express();
    app.use(express.json());
    app.use("/ops/push", requireOpsToken, createPushRouter());
  });

  afterEach(() => {
    delete process.env.OPS_TOKEN;
  });

  it("POST /ops/push returns 401 without an ops token", async () => {
    const res = await request(app).post("/ops/push").send({ to: "ExponentPushToken[abc]" });
    expect(res.status).toBe(401);
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("POST /ops/push returns 400 for an invalid body", async () => {
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer test-token-123")
      .send({ title: "no to" });
    expect(res.status).toBe(400);
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("POST /ops/push returns 400 when batch exceeds 100 messages", async () => {
    const messages = Array.from({ length: 101 }, (_, i) => ({
      to: `ExponentPushToken[${i}]`,
      title: `Msg ${i}`,
    }));
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer test-token-123")
      .send(messages);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("batch exceeds 100 messages");
    expect(mockSendBatch).not.toHaveBeenCalled();
  });

  it("POST /ops/push returns 202 for a valid single message", async () => {
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer test-token-123")
      .send({ to: "ExponentPushToken[abc]", title: "Hi" });
    expect(res.status).toBe(202);
    expect(res.body.ok).toBe(true);
    expect(res.body.queued).toBe(1);
    expect(res.body.tickets).toEqual([
      { ok: true, ticket: { status: "ok", id: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" }, index: 0 },
    ]);
    expect(mockSendBatch).toHaveBeenCalledTimes(1);
  });

  it("POST /ops/push returns 202 for an array of messages", async () => {
    (mockSendBatch as any).mockResolvedValue([
      { ok: true, ticket: { status: "ok", id: "ticket-a" }, index: 0 },
      { ok: true, ticket: { status: "ok", id: "ticket-b" }, index: 1 },
    ]);
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer test-token-123")
      .send([
        { to: "ExponentPushToken[a]", title: "A" },
        { to: "ExponentPushToken[b]", title: "B" },
      ]);
    expect(res.status).toBe(202);
    expect(res.body.queued).toBe(2);
    expect(res.body.tickets).toEqual([
      { ok: true, ticket: { status: "ok", id: "ticket-a" }, index: 0 },
      { ok: true, ticket: { status: "ok", id: "ticket-b" }, index: 1 },
    ]);
    expect(mockSendBatch).toHaveBeenCalledTimes(1);
  });

  it("POST /ops/push returns 202 when some tickets error", async () => {
    (mockSendBatch as any).mockResolvedValue([
      { ok: true, ticket: { status: "ok", id: "ticket-ok" }, index: 0 },
      { ok: false, ticket: { status: "error", id: null, details: { error: "DeviceNotRegistered" } }, index: 1, error: "DeviceNotRegistered" },
    ]);
    const res = await request(app)
      .post("/ops/push")
      .set("Authorization", "Bearer test-token-123")
      .send([
        { to: "ExponentPushToken[a]", title: "A" },
        { to: "ExponentPushToken[b]", title: "B" },
      ]);
    expect(res.status).toBe(202);
    expect(res.body.queued).toBe(2);
    expect(res.body.tickets).toEqual([
      { ok: true, ticket: { status: "ok", id: "ticket-ok" }, index: 0 },
      { ok: false, ticket: { status: "error", id: null, details: { error: "DeviceNotRegistered" } }, index: 1, error: "DeviceNotRegistered" },
    ]);
  });

  it("GET /ops/push/tickets returns 401 without an ops token", async () => {
    const res = await request(app).get("/ops/push/tickets");
    expect(res.status).toBe(401);
  });

  it("GET /ops/push/tickets returns 200 with an ops token", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValueOnce([
      {
        id: 1,
        network: "testnet",
        ticketId: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
        message: { to: "ExponentPushToken[abc]", title: "Hi" },
        status: "ok",
        details: null,
        createdAt: new Date("2025-01-01T00:00:00Z"),
        receiptAt: null,
        receipt: null,
        tokenHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
    ]);
    const res = await request(app)
      .get("/ops/push/tickets")
      .set("Authorization", "Bearer test-token-123");
    expect(res.status).toBe(200);
    expect(res.body.tickets).toHaveLength(1);
    expect(res.body.tickets[0].message.to).toMatch(/^<hashed/);
  });

  it("DELETE /ops/push/tokens/:tokenHash returns 400 for a non-hex hash", async () => {
    const res = await request(app)
      .delete("/ops/push/tokens/not-a-hex")
      .set("Authorization", "Bearer test-token-123");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("tokenHash must be a 64-char hex string");
  });

  it("DELETE /ops/push/tokens/:tokenHash returns 404 when the token is not found", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValueOnce([]);
    const res = await request(app)
      .delete("/ops/push/tokens/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
      .set("Authorization", "Bearer test-token-123");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("token not found");
  });

  it("DELETE /ops/push/tokens/:tokenHash marks the token inactive", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValueOnce([
      { id: 1, network: "testnet", ticketId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    ]);
    mockPrisma.pushToken.updateMany.mockResolvedValueOnce({ count: 1 });
    const res = await request(app)
      .delete("/ops/push/tokens/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
      .set("Authorization", "Bearer test-token-123");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(mockPrisma.pushToken.updateMany).toHaveBeenCalledWith({
      where: {
        network: "testnet",
        token: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
      data: { active: false },
    });
  });
});
