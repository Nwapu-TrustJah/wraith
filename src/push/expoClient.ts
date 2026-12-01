import { ExpoPushMessage, ExpoPushTicket } from "./types";
import { shouldRetry, backoffForAttempt, retryBudgetMs } from "./retry";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";

export interface ExpoClientOptions {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

/**
 * Minimal Expo push HTTP/2 client.
 *
 * Sends batches (up to 100 messages per request), respects the 429 retry
 * policy and the non-retry on 400/401, and returns the canonical ticket
 * array (one ticket per message, in request order).
 *
 * Also exposes getReceipts for polling receipts later (used by the scheduler).
 */
export class ExpoClient {
  private readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  private readonly timeoutMs: number;

  constructor(options: ExpoClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = retryBudgetMs();
  }

  /**
   * Send one message (scalar convenience wrapper around sendBatch).
   */
  async sendOne(message: ExpoPushMessage): Promise<ExpoPushTicket> {
    const batch = await this.sendBatch([message]);
    return batch[0];
  }

  /**
   * Send up to 100 messages in one HTTP request, retrying on 429/5xx.
   *
   * The messages are sent in a single POST body as JSON (either a single
   * message object, or an array if there is more than one). Expo returns one
   * ticket per message, in the same order as the request.
   *
   * Returns the ticket array (status "ok" for each successful handoff, or
   * "error" with details for failures).
   */
  async sendBatch(messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]> {
    const body: ExpoPushMessage[] | ExpoPushMessage = messages.length === 1 ? messages[0] : messages;

    const response = await this._postWithRetry(body);
    const json = (await response.json().catch(() => null)) as { data?: ExpoPushTicket[] } | null;

    if (!response.ok) {
      throw new ExpoSendError(response.status, response.statusText ?? "expo request failed");
    }

    const tickets = json?.data;
    if (!Array.isArray(tickets)) {
      throw new ExpoSendError(response.status, `expected data array, got: ${JSON.stringify(json)}`);
    }

    if (tickets.length !== messages.length) {
      throw new ExpoSendError(
        response.status,
        `expected ${messages.length} tickets, got ${tickets.length}`,
      );
    }

    return tickets;
  }

  /**
   * Fetch push receipts for a set of ticket ids.
   *
   * Expo's receipts endpoint accepts { ids: [...] } and returns
   * { data: { [ticketId]: { status, details } } }.
   */
  async getReceipts(ticketIds: string[]): Promise<{ data: Record<string, { status: string; details?: { error?: string; expoPushToken?: string } }> }> {
    const response = await this.fetchImpl(EXPO_RECEIPTS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ ids: ticketIds }),
    });

    if (!response.ok) {
      throw new ExpoSendError(response.status, "expo receipts request failed");
    }

    const json = (await response.json().catch(() => null)) as { data?: Record<string, unknown> } | null;
    return {
      data: (json?.data ?? {}) as Record<string, { status: string; details?: { error?: string; expoPushToken?: string } }>,
    };
  }

  private async _postWithRetry(body: ExpoPushMessage[] | ExpoPushMessage): Promise<Response> {
    const deadline = Date.now() + this.timeoutMs;
    let attempt = 0;

    while (true) {
      attempt++;
      const elapsed = Date.now();
      const remaining = deadline - elapsed;
      if (remaining <= 0) {
        throw new ExpoSendError(408, "expo send timed out after retries");
      }

      try {
        const response = await this.fetchImpl(EXPO_PUSH_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(body),
        });

        if (response.ok) {
          return response;
        }

        const statusCode = response.status;
        if (!shouldRetry(statusCode)) {
          return response;
        }

        const backoff = backoffForAttempt(attempt);
        const wait = Math.min(backoff, remaining);
        if (wait <= 0) {
          throw new ExpoSendError(statusCode, "expo send timed out before retry could start");
        }
        await this._sleep(wait);
      } catch (err) {
        if (err instanceof ExpoSendError) {
          throw err;
        }
        if (!shouldRetryNetworkError(err)) {
          throw err;
        }
        const backoff = backoffForAttempt(attempt);
        const wait = Math.min(backoff, deadline - Date.now());
        if (wait <= 0) {
          throw new ExpoSendError(408, "expo send timed out after retries");
        }
        await this._sleep(wait);
      }
    }
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/** Network errors that are worth retrying (transient). */
function shouldRetryNetworkError(err: unknown): boolean {
  if (err instanceof Error) {
    const name = err.name;
    if (
      name === "AbortError" ||
      name === "TimeoutError" ||
      name === "FetchError" ||
      (name === "TypeError" && /fetch/i.test(err.message))
    ) {
      return true;
    }
  }
  return false;
}

/** Thrown when the Expo request itself fails (non-2xx) and we chose not to retry. */
export class ExpoSendError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
    this.name = "ExpoSendError";
  }
}
