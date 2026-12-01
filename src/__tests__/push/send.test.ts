import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { prisma } from "../../db";
import { sendBatch } from "../../push/index";
import { chunkMessages } from "../../push/rateLimiter";
import type { ExpoPushMessage, ExpoPushTicket } from "../../push/types";
import { createHash } from "crypto";

// Mock DB for send tests.
jest.mock("../../db", () => ({
  prisma: {
    pushToken: {
      updateMany: jest.fn(),
    },
    pushTicket: {
      create: jest.fn(),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  },
  getLastIndexedLedger: jest.fn<() => Promise<number>>().mockResolvedValue(1000),
}));

const { prisma: mockPrisma } = require("../../db");

// ─── sendBatch ────────────────────────────────────────────────────────────────

describe("sendBatch (push/index.ts)", () => {
  beforeEach(() => { jest.clearAllMocks(); return; });

  it("stores one PushTicket per message and returns results in order", async () => {
    const messages: ExpoPushMessage[] = [
      { to: "ExponentPushToken[aaa]", title: "A" },
      { to: "ExponentPushToken[bbb]", title: "B" },
    ];
    const tickets: ExpoPushTicket[] = [
      { status: "ok", id: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" },
      { status: "ok", id: "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB" },
    ];

    mockPrisma.pushTicket.create
      .mockResolvedValueOnce({
        id: 1,
        network: "testnet",
        ticketId: tickets[0].id,
        tokenHash: createHash("sha256").update(messages[0].to).digest("hex"),
        message: messages[0],
        status: "ok",
        details: null,
        createdAt: new Date(),
        receiptAt: null,
        receipt: null,
      } as Parameters<typeof mockPrisma.pushTicket.create>[0])
      .mockResolvedValueOnce({
        id: 2,
        network: "testnet",
        ticketId: tickets[1].id,
        tokenHash: createHash("sha256").update(messages[1].to).digest("hex"),
        message: messages[1],
        status: "ok",
        details: null,
        createdAt: new Date(),
        receiptAt: null,
        receipt: null,
      } as Parameters<typeof mockPrisma.pushTicket.create>[0]);

    const client = {
      sendBatch: jest.fn<(messages: ExpoPushMessage[]) => Promise<ExpoPushTicket[]>>().mockResolvedValue(tickets),
    } as unknown as Parameters<typeof sendBatch>[0];

    const results = await sendBatch(client, messages, chunkMessages(messages));

    expect(results).toHaveLength(2);
    expect(results[0].ok).toBe(true);
    expect(results[0].ticket.id).toBe(tickets[0].id);
    expect(results[1].ok).toBe(true);
    expect(results[1].ticket.id).toBe(tickets[1].id);
    expect(mockPrisma.pushTicket.create).toHaveBeenCalledTimes(2);
  });

  it("stores error tickets and returns ok=false", async () => {
    const messages: ExpoPushMessage[] = [{ to: "ExponentPushToken[err]" }];
    const ticket: ExpoPushTicket = {
      status: "error",
      message: "bad token",
      details: { error: "InvalidCredentials" },
    };

    mockPrisma.pushTicket.create.mockResolvedValueOnce({
      id: 3,
      network: "testnet",
      ticketId: null,
      tokenHash: createHash("sha256").update(messages[0].to).digest("hex"),
      message: messages[0],
      status: "error",
      details: { error: "InvalidCredentials" },
      createdAt: new Date(),
      receiptAt: null,
      receipt: null,
    } as Parameters<typeof mockPrisma.pushTicket.create>[0]);

    const client = {
      sendBatch: jest.fn<(messages: ExpoPushMessage[]) => Promise<ExpoPushTicket[]>>().mockResolvedValue([ticket]),
    } as unknown as Parameters<typeof sendBatch>[0];

    const results = await sendBatch(client, messages, chunkMessages(messages));
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toBe("InvalidCredentials");
    expect(mockPrisma.pushTicket.create).toHaveBeenCalledTimes(1);
  });

  it("marks a token inactive when the ticket is DeviceNotRegistered", async () => {
    const messages: ExpoPushMessage[] = [{ to: "ExponentPushToken[dead]" }];
    const ticket: ExpoPushTicket = {
      status: "error",
      details: { error: "DeviceNotRegistered" },
    };

    mockPrisma.pushTicket.create.mockResolvedValueOnce({
      id: 4,
      network: "testnet",
      ticketId: null,
      tokenHash: createHash("sha256").update(messages[0].to).digest("hex"),
      message: messages[0],
      status: "error",
      details: { error: "DeviceNotRegistered" },
      createdAt: new Date(),
      receiptAt: null,
      receipt: null,
    } as Parameters<typeof mockPrisma.pushTicket.create>[0]);
    mockPrisma.pushToken.updateMany.mockResolvedValueOnce({ count: 1 });

    const client = {
      sendBatch: jest.fn<(messages: ExpoPushMessage[]) => Promise<ExpoPushTicket[]>>().mockResolvedValue([ticket]),
    } as unknown as Parameters<typeof sendBatch>[0];

    const results = await sendBatch(client, messages, chunkMessages(messages));
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toBe("DeviceNotRegistered");
    expect(mockPrisma.pushToken.updateMany).toHaveBeenCalledWith({
      where: {
        network: "testnet",
        token: expect.any(String),
      },
      data: { active: false },
    });
  });

  it("does not mark the token inactive for other error codes", async () => {
    const messages: ExpoPushMessage[] = [{ to: "ExponentPushToken[other]" }];
    const ticket: ExpoPushTicket = {
      status: "error",
      details: { error: "InvalidCredentials" },
    };

    mockPrisma.pushTicket.create.mockResolvedValueOnce({
      id: 5,
      network: "testnet",
      ticketId: null,
      tokenHash: createHash("sha256").update(messages[0].to).digest("hex"),
      message: messages[0],
      status: "error",
      details: { error: "InvalidCredentials" },
      createdAt: new Date(),
      receiptAt: null,
      receipt: null,
    } as Parameters<typeof mockPrisma.pushTicket.create>[0]);

    const client = {
      sendBatch: jest.fn<(messages: ExpoPushMessage[]) => Promise<ExpoPushTicket[]>>().mockResolvedValue([ticket]),
    } as unknown as Parameters<typeof sendBatch>[0];

    const results = await sendBatch(client, messages, chunkMessages(messages));
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toBe("InvalidCredentials");
    expect(mockPrisma.pushToken.updateMany).not.toHaveBeenCalled();
  });

  it("handles an empty message set gracefully", async () => {
    const client = {
      sendBatch: jest.fn<(messages: ExpoPushMessage[]) => Promise<ExpoPushTicket[]>>().mockResolvedValue([]),
    } as unknown as Parameters<typeof sendBatch>[0];
    const results = await sendBatch(client, [], chunkMessages([]));
    expect(results).toHaveLength(0);
    expect(mockPrisma.pushTicket.create).not.toHaveBeenCalled();
    expect(mockPrisma.pushToken.updateMany).not.toHaveBeenCalled();
  });

  it("respects the batch size cap by chunking", async () => {
    const messages: ExpoPushMessage[] = Array.from({ length: 250 }, (_, i) => ({
      to: `ExponentPushToken[${i}`,
      title: `Msg ${i}`,
    }));

    messages.forEach((msg, idx) =>
      mockPrisma.pushTicket.create.mockResolvedValueOnce({
        id: idx + 1000,
        network: "testnet",
        ticketId: `ticket-${idx}`,
        tokenHash: createHash("sha256").update(msg.to).digest("hex"),
        message: msg,
        status: "ok",
        details: null,
        createdAt: new Date(),
        receiptAt: null,
        receipt: null,
      } as Parameters<typeof mockPrisma.pushTicket.create>[0]),
    );

    const tickets: ExpoPushTicket[] = messages.map((_, idx) => ({
      status: "ok" as const,
      id: `ticket-${idx}`,
    }));

    const client = {
      sendBatch: jest.fn<(messages: ExpoPushMessage[]) => Promise<ExpoPushTicket[]>>().mockResolvedValue(tickets),
    } as unknown as Parameters<typeof sendBatch>[0];

    const chunks = chunkMessages(messages);
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toHaveLength(100);
    expect(chunks[1]).toHaveLength(100);
    expect(chunks[2]).toHaveLength(50);

    const results = await sendBatch(client, messages, chunks);
    expect(results).toHaveLength(250);
    expect(mockPrisma.pushTicket.create).toHaveBeenCalledTimes(250);
  });
});
