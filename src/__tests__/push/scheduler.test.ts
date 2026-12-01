import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { createReceiptScheduler } from "../../push/scheduler";
import type { ExpoClient } from "../../push/expoClient";

// Mock DB so the scheduler doesn't try to connect to a real database.
jest.mock("../../db", () => ({
  prisma: {
    pushTicket: {
      findMany: jest.fn().mockResolvedValue([] as never),
      findUnique: jest.fn().mockResolvedValue(null as never),
      update: jest.fn(),
    },
    pushToken: {
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));

const { prisma: mockPrisma } = require("../../db");

type ReceiptData = Record<string, { status: string; details?: { error?: string; expoPushToken?: string } }>;

function makeOverdueTicket(id: number, ticketId: string, network = "testnet") {
  return {
    id,
    network,
    ticketId,
    createdAt: new Date(Date.now() - 20 * 60 * 1000), // 20 minutes ago (> 15 min threshold)
    receipt: null as null,
  };
}

function mockGetReceipts(resolves: ReceiptData) {
  return jest.fn((ticketIds: string[]) => Promise.resolve({ data: resolves })) as jest.Mock;
}

describe("createReceiptScheduler", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([]);
    (mockPrisma.pushTicket.update as any).mockResolvedValue({ id: 1 });
    (mockPrisma.pushToken.updateMany as any).mockResolvedValue({ count: 1 });
  });

  it("returns a scheduler with start and stop", () => {
    const client = {
      getReceipts: mockGetReceipts({}),
    } as unknown as ExpoClient;
    const scheduler = createReceiptScheduler(client, 1000);
    expect(typeof scheduler.start).toBe("function");
    expect(typeof scheduler.stop).toBe("function");
    scheduler.start();
    scheduler.stop();
  });

  it("runs the poller immediately on start", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([makeOverdueTicket(1, "ticket-1")]);
    const client = {
      getReceipts: mockGetReceipts({ "ticket-1": { status: "ok" } }),
    } as unknown as ExpoClient;
    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(client.getReceipts).toHaveBeenCalledWith(["ticket-1"]);
    scheduler.stop();
  });

  it("calls getReceipts and records the receipt", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([makeOverdueTicket(1, "ticket-1")]);
    (mockPrisma.pushTicket.findUnique as any).mockResolvedValue({
      id: 1,
      network: "testnet",
      ticketId: "ticket-1",
      tokenHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      message: { to: "ExponentPushToken[abc]" },
      status: "ok",
      details: null,
      createdAt: new Date(),
      receiptAt: null,
      receipt: null,
    });
    const client = {
      getReceipts: mockGetReceipts({ "ticket-1": { status: "ok", details: { expoPushToken: "ExponentPushToken[abc]" } } }),
    } as unknown as ExpoClient;
    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(client.getReceipts).toHaveBeenCalledWith(["ticket-1"]);
    expect(mockPrisma.pushTicket.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        receiptAt: expect.any(Date),
        receipt: expect.objectContaining({ status: "ok" }),
      },
    });
    scheduler.stop();
  });

  it("marks the token inactive when the receipt is DeviceNotRegistered", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([makeOverdueTicket(1, "ticket-1")]);
    (mockPrisma.pushTicket.findUnique as any).mockResolvedValue({
      id: 1,
      network: "testnet",
      ticketId: "ticket-1",
      tokenHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      message: { to: "ExponentPushToken[dead]" },
      status: "error",
      details: { error: "DeviceNotRegistered" },
      createdAt: new Date(),
      receiptAt: null,
      receipt: null,
    });
    const client = {
      getReceipts: mockGetReceipts({ "ticket-1": { status: "error", details: { error: "DeviceNotRegistered", expoPushToken: "ExponentPushToken[dead]" } } }),
    } as unknown as ExpoClient;
    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(client.getReceipts).toHaveBeenCalledWith(["ticket-1"]);
    expect(mockPrisma.pushToken.updateMany).toHaveBeenCalledWith({
      where: { network: "testnet", token: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      data: { active: false },
    });
    expect(mockPrisma.pushTicket.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        receiptAt: expect.any(Date),
        receipt: expect.objectContaining({
          status: "error",
          details: { error: "DeviceNotRegistered", expoPushToken: "ExponentPushToken[dead]" },
        }),
      },
    });
    scheduler.stop();
  });

  it("does not start a second interval if start is called twice", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([makeOverdueTicket(1, "ticket-1")]);
    const client = {
      getReceipts: mockGetReceipts({ "ticket-1": { status: "ok" } }),
    } as unknown as ExpoClient;
    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(client.getReceipts).toHaveBeenCalledTimes(1);
    // Second start() should be a no-op (interval already running).
    scheduler.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(client.getReceipts).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it("does nothing when there are no overdue tickets", async () => {
    (mockPrisma.pushTicket.findMany as any).mockResolvedValue([]);
    const client = {
      getReceipts: mockGetReceipts({}),
    } as unknown as ExpoClient;
    const scheduler = createReceiptScheduler(client, 60_000);
    scheduler.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(client.getReceipts).not.toHaveBeenCalled();
    scheduler.stop();
  });
});
