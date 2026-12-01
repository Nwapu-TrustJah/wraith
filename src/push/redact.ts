/**
 * Redaction helpers for push-ticket payloads.
 *
 * PushTicket.message is stored verbatim from the send attempt, including the raw
 * Expo push token in `message.to`. That token is semi-sensitive: it is the only
 * credential a device presents to receive pushes, so it should not appear in
 * logs, JSON API responses, or exported audit rows unless the caller has
 * explicit access to the full PushToken row.
 *
 * We redact at the message level rather than at the token level so the rest of
 * the ticket (title, body, data, send time, status) stays readable for ops.
 */

/** Replace the `to` field with a placeholder derived from the token hash. */
export function redactMessage(message: Record<string, unknown>, tokenHash: string): Record<string, unknown> {
  const out = { ...message } as Record<string, unknown>;
  if (typeof out.to === "string" && out.to.length > 0) {
    out.to = `<hashed:${tokenHash.slice(0, 8)}…>`;
  }
  return out;
}

/** Redacted shape returned by API and audit queries. */
export type RedactedPushTicket = {
  id: number;
  network: string;
  ticketId: string | null;
  /** `to` is redacted; the rest of the message is intact. */
  message: Record<string, unknown>;
  status: "ok" | "error";
  details: Record<string, unknown> | null;
  createdAt: Date;
  receiptAt: Date | null;
  receipt: Record<string, unknown> | null;
  /** Short label of the owning token, if one was stored. */
  tokenLabel: string | null;
};

export function toRedacted(
  ticket: {
    id: number;
    network: string;
    ticketId: string | null;
    message: Record<string, unknown>;
    status: string;
    details: Record<string, unknown> | null;
    createdAt: Date;
    receiptAt: Date | null;
    receipt: Record<string, unknown> | null;
    tokenLabel: string | null;
  },
  tokenHash: string,
): RedactedPushTicket {
  return {
    id: ticket.id,
    network: ticket.network,
    ticketId: ticket.ticketId,
    message: redactMessage(ticket.message, tokenHash),
    status: ticket.status as "ok" | "error",
    details: ticket.details,
    createdAt: ticket.createdAt,
    receiptAt: ticket.receiptAt,
    receipt: ticket.receipt,
    tokenLabel: ticket.tokenLabel,
  };
}
