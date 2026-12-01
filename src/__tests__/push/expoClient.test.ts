import { describe, it, expect, jest } from "@jest/globals";
import { ExpoClient, ExpoSendError } from "../../push/expoClient";
import type { ExpoPushTicket } from "../../push/types";

describe("ExpoClient", () => {
  it("exposes sendOne and sendBatch", () => {
    const client = new ExpoClient();
    expect(typeof client.sendOne).toBe("function");
    expect(typeof client.sendBatch).toBe("function");
  });

  it("constructor accepts a fetchImpl override", () => {
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>();
    const client = new ExpoClient({ fetchImpl });
    expect(client).toBeInstanceOf(ExpoClient);
  });
});

describe("ExpoClient retry behaviour", () => {
  const okResponse = {
    ok: true,
    status: 200,
    statusText: "OK",
    json: () => Promise.resolve({ data: [{ status: "ok", id: "abc" }] }),
  } as unknown as Response;

  const failingResponse = (status: number) => ({
    ok: false,
    status,
    statusText: "Error",
    json: () => Promise.resolve({}),
  } as unknown as Response);

  it("throws ExpoSendError on non-retryable 400", async () => {
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(failingResponse(400));
    const client = new ExpoClient({ fetchImpl });
    await expect(client.sendBatch([{ to: "ExponentPushToken[x]" }])).rejects.toThrow(ExpoSendError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("throws ExpoSendError on non-retryable 401", async () => {
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(failingResponse(401));
    const client = new ExpoClient({ fetchImpl });
    await expect(client.sendBatch([{ to: "ExponentPushToken[x]" }])).rejects.toThrow(ExpoSendError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries on 429 until a success", async () => {
    let callCount = 0;
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
      callCount++;
      if (callCount <= 3) return failingResponse(429);
      return okResponse;
    });
    const client = new ExpoClient({ fetchImpl });
    const tickets = await client.sendBatch([{ to: "ExponentPushToken[x]" }]);
    expect(tickets).toHaveLength(1);
    expect(tickets[0].status).toBe("ok");
    expect(callCount).toBeGreaterThan(1);
  }, 20000);

  it("retries on 5xx", async () => {
    let callCount = 0;
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => {
      callCount++;
      if (callCount === 1) return failingResponse(503);
      return okResponse;
    });
    const client = new ExpoClient({ fetchImpl });
    const tickets = await client.sendBatch([{ to: "ExponentPushToken[x]" }]);
    expect(tickets).toHaveLength(1);
    expect(tickets[0].status).toBe("ok");
    expect(callCount).toBeGreaterThan(1);
  });

  it("returns tickets in the same order as messages", async () => {
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: () =>
        Promise.resolve({
          data: [
            { status: "ok", id: "a" },
            { status: "error", message: "bad", details: { error: "DeviceNotRegistered" } },
          ],
        }),
    } as unknown as Response);
    const client = new ExpoClient({ fetchImpl });
    const tickets = await client.sendBatch([
      { to: "ExponentPushToken[first]" },
      { to: "ExponentPushToken[second]" },
    ]);
    expect(tickets).toHaveLength(2);
    expect(tickets[0].status).toBe("ok");
    expect(tickets[1].status).toBe("error");
  });

  it("throws when ticket count does not match message count", async () => {
    const fetchImpl = jest.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: () => Promise.resolve({ data: [{ status: "ok", id: "a" }] }),
    } as unknown as Response);
    const client = new ExpoClient({ fetchImpl });
    await expect(
      client.sendBatch([{ to: "ExponentPushToken[a]" }, { to: "ExponentPushToken[b]" }]),
    ).rejects.toThrow(/expected 2 tickets, got 1/);
  });
});
