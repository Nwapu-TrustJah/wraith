#!/usr/bin/env node
import "dotenv/config";
import { parseArgs } from "../cli";
import { prisma } from "../db";
import type { ExpoPushMessage } from "./types";
import { chunkMessages } from "./rateLimiter";

const USAGE = `Usage:
  ts-node src/push/cli.ts send --message <json> [options]
  ts-node src/push/cli.ts list --limit <n>

Commands:

  send     Send one push message (or --batch-file) to Expo and store the ticket.
           --message is a JSON string of the ExpoPushMessage body.
           --batch-file is a path to a JSON file containing an array of messages.

Options for send:
  --dry-run            Do not actually POST to Expo; print what would be sent.
  --batch-file <path>  Read messages from a JSON file (array of ExpoPushMessage).
  --message <json>     One message as a JSON string.

Options for list:
  --limit <n>          Number of tickets to show (default: 20).
`;

function jsonTrim(s: string): string {
  return s.trim().replace(/^['"]+|['"]+$/g, "");
}

async function cmdSend(args: Record<string, string | number | boolean>): Promise<void> {
  const dryRun = args["dry-run"] === true;

  let messages: ExpoPushMessage[];

  if (args["batch-file"]) {
    const raw = require("fs").readFileSync(String(args["batch-file"]), "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      console.error("ERROR: --batch-file must contain a JSON array of messages.\n");
      process.exit(1);
    }
    messages = parsed as ExpoPushMessage[];
  } else if (args["message"]) {
    const parsed = JSON.parse(jsonTrim(String(args["message"])));
    messages = Array.isArray(parsed) ? (parsed as ExpoPushMessage[]) : [(parsed as ExpoPushMessage)];
  } else {
    console.error("ERROR: --message or --batch-file is required.\n");
    console.error(USAGE);
    process.exit(1);
  }

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (typeof m.to !== "string" || m.to.trim().length === 0) {
      console.error(`ERROR: message[${i}] is not a valid ExpoPushMessage (missing 'to').\n`);
      process.exit(1);
    }
  }

  if (dryRun) {
    const batches = chunkMessages(messages);
    console.log(`[push] dry-run: would send ${messages.length} message(s) in ${batches.length} batch(es).`);
    batches.forEach((batch, i) => {
      console.log(`[push] dry-run batch ${i + 1}: ${batch.length} message(s)`);
      batch.forEach((m) => {
        console.log(`  to=${m.to} title=${m.title ?? "(none)"}`);
      });
    });
    return;
  }

  const { sendBatch } = await import("./index");
  const { ExpoClient } = await import("./expoClient");
  const client = new ExpoClient();
  const results = await sendBatch(client, messages, chunkMessages(messages));
  console.log(`[push] sent ${results.filter((r) => r.ok).length}/${results.length} message(s).`);
  for (const r of results) {
    if (!r.ok) {
      console.log(`  FAIL ${r.index}: ${r.error}`);
    }
  }
}

async function cmdList(args: Record<string, string | number | boolean>): Promise<void> {
  const limit = (args["limit"] as number) || 20;
  const tickets = await prisma.pushTicket.findMany({
    orderBy: { createdAt: "desc" },
    take: limit,
    select: {
      id: true,
      ticketId: true,
      status: true,
      details: true,
      createdAt: true,
      receiptAt: true,
      receipt: true,
      message: true,
    },
  });

  if (tickets.length === 0) {
    console.log("[push] no tickets stored.");
    return;
  }

  for (const t of tickets) {
    const to = String((t.message as Record<string, unknown>).to ?? "(missing)");
    console.log(
      `[push] #${t.id} ${t.status} | ticketId=${t.ticketId ?? "(none)"} | to=${to} | ${t.createdAt.toISOString()}`,
    );
    if (t.details && typeof t.details === "object") {
      console.log(`  details=${JSON.stringify(t.details)}`);
    }
    if (t.ticketId) {
      console.log(`  receipt=${t.receipt ? JSON.stringify(t.receipt) : "(not polled yet)"} | receiptAt=${t.receiptAt ? t.receiptAt.toISOString() : "(none)"}`);
    }
  }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  switch (cmd) {
    case "send":
      await cmdSend(args);
      break;
    case "list":
      await cmdList(args);
      break;
    default:
      console.error(`Unknown command: ${cmd ?? "(none)"}\n`);
      console.error(USAGE);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("[push/cli] fatal:", err);
  process.exit(1);
});
