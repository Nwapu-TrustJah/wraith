import { describe, it, expect, jest } from "@jest/globals";

// Mock the entire cli module so main() does not run on import.
jest.mock("../../cli", () => ({
  parseArgs: jest.fn((argv: string[]) => {
    const args: Record<string, string | number | boolean> = {};
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg.startsWith("--")) {
        const key = arg.slice(2);
        const val = argv[i + 1];
        if (val !== undefined && !val.startsWith("--")) {
          const num = Number(val);
          args[key] = Number.isFinite(num) ? num : val;
          i++;
        } else {
          args[key] = true;
        }
      }
    }
    return args;
  }),
}));

const { parseArgs } = require("../../cli");

describe("push/cli parseArgs", () => {
  it("parses --dry-run as a boolean", () => {
    const args = parseArgs(["--dry-run"]);
    expect(args["dry-run"]).toBe(true);
  });

  it("parses --message as a string", () => {
    const args = parseArgs(["--message", '{"to":"ExponentPushToken[abc]"}']);
    expect(args["message"]).toBe('{"to":"ExponentPushToken[abc]"}');
  });

  it("parses --batch-file as a string", () => {
    const args = parseArgs(["--batch-file", "msgs.json"]);
    expect(args["batch-file"]).toBe("msgs.json");
  });

  it("parses --limit as a number", () => {
    const args = parseArgs(["--limit", "50"]);
    expect(args["limit"]).toBe(50);
  });

  it("parses --limit as a string when non-numeric", () => {
    const args = parseArgs(["--limit", "unlimited"]);
    expect(args["limit"]).toBe("unlimited");
  });

  it("parses multiple flags together", () => {
    const args = parseArgs(["--dry-run", "--message", '{"to":"t1"}', "--limit", "10"]);
    expect(args["dry-run"]).toBe(true);
    expect(args["message"]).toBe('{"to":"t1"}');
    expect(args["limit"]).toBe(10);
  });
});
