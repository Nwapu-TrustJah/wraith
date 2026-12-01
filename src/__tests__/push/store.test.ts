import { describe, it, expect, jest } from "@jest/globals";
import { prisma } from "../../db";
import { createHash } from "crypto";
import { storeTicket, recordReceipt, listTickets, markTokenDeadByReceipt } from "../../push/store";
import { ExpoPushTicket, ExpoPushMessage } from "../../push/types";

// Mock DB + dependencies for push store tests.
jest.mock("../../db", () => ({
  prisma: {
    pushToken: {
      create: jest.fn(),
      findMany: jest.fn<() => Promise<Array<{ token: string; label: string | null }>>>().mockResolvedValue([]),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    pushTicket: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn<() => Promise<Array<{ id: number; network: string; ticketId: string | null; message: unknown; status: string; details: unknown; createdAt: Date; receiptAt: Date | null; receipt: unknown; tokenHash: string }>>>().mockResolvedValue([]),
      update: jest.fn(),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  },
  getLastIndexedLedger: jest.fn<() => Promise<number>>().mockResolvedValue(1000),
}));

const { prisma: mockPrisma } = require("../../db");

// ─── storeTicket ──────────────────────────────────────────────────────────────

describe("storeTicket", () => {
  beforeEach(() => { jest.clearAllMocks(); return; });

  it("persists one ticket row and returns the token hash", async () => {
    const message: ExpoPushMessage = { to: "ExponentPushToken[abc]", title: "Hi", body: "hello" };
    const ticket: ExpoPushTicket = { status: "ok", id: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" };
    mockPrisma.pushTicket.create.mockResolvedValueOnce({
      id: 1,
      network: "testnet",
      ticketId: ticket.id,
      tokenHash: createHash("sha256").update(message.to).digest("hex"),
      message,
      status: "ok",
      details: null,
      createdAt: new Date(),
      receiptAt: null,
      receipt: null,
    });

    const result = await storeTicket("testnet" as "testnet" | "mainnet", message, ticket);
    expect(result.row.id).toBe(1);
    expect(result.row.ticketId).toBe(ticket.id);
    expect(result.row.status).toBe("ok");
    expect(result.tokenHash).toEqual(
      createHash("sha256").update(message.to).digest("hex"),
    );
    expect(mockPrisma.pushTicket.create).toHaveBeenCalled();
  });

  it("persists an error ticket with details", async () => {
    const message: ExpoPushMessage = { to: "ExponentPushToken[def]" };
    const ticket: ExpoPushTicket = {
      status: "error",
      message: "bad token",
      details: { error: "DeviceNotRegistered" },
    };
    mockPrisma.pushTicket.create.mockResolvedValueOnce({
      id: 2,
      network: "mainnet",
      ticketId: null,
      tokenHash: createHash("sha256").update(message.to).digest("hex"),
      message,
      status: "error",
      details: { error: "DeviceNotRegistered" },
      createdAt: new Date(),
      receiptAt: null,
      receipt: null,
    });

    const result = await storeTicket("mainnet" as "testnet" | "mainnet", message, ticket);
    expect(result.row.status).toBe("error");
    expect(result.row.details).toEqual({ error: "DeviceNotRegistered" });
  });

  it("stores a ticket label when given", async () => {
    const message: ExpoPushMessage = { to: "ExponentPushToken[ghi]" };
    const ticket: ExpoPushTicket = { status: "ok", id: "id-1" };
    mockPrisma.pushTicket.create.mockResolvedValueOnce({
      id: 3,
      network: "testnet",
      ticketId: ticket.id,
      tokenHash: createHash("sha256").update(message.to).digest("hex"),
      message,
      status: "ok",
      details: null,
      createdAt: new Date(),
      receiptAt: null,
      receipt: null,
    });

    const result = await storeTicket("testnet" as "testnet" | "mainnet", message, ticket, "user-42");
    expect(result.row.tokenLabel).toBe("user-42");
    expect(result.tokenLabel).toBe("user-42");
  });
});

// ─── recordReceipt ─────────────────────────────────────────────────────────────

describe("recordReceipt", () => {
  it("updates the ticket with the receipt", async () => {
    mockPrisma.pushTicket.update.mockResolvedValueOnce({ id: 1 });
    await recordReceipt(1, { status: "ok" });
    expect(mockPrisma.pushTicket.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        receiptAt: expect.any(Date),
        receipt: expect.any(Object),
      },
    });
  });
});
