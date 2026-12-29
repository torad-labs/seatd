import { describe, expect, test } from "bun:test";
import { EXIT_BAD_INVOCATION, EXIT_FAILED, jsonOf, NO_DAEMON_ROOT, seatdAt, seatdAttachAt } from "./_cli.ts";
import { FAST_TEST_TIMEOUT_MS } from "./_fleet.ts";

/** Bad invocations, `--help`, and `seatd-attach`'s own usage, none of which reach a daemon. See `_cli.ts`. */

test(
  "a bad invocation prints a reason and the usage to stderr, exits 2, and never reaches a daemon",
  async () => {
    const run = await seatdAt(NO_DAEMON_ROOT, ["frobnicate"]);
    expect(run.exitCode).toBe(EXIT_BAD_INVOCATION);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("seatd: unknown command frobnicate");
    expect(run.stderr).toContain("usage: seatd");
  },
  FAST_TEST_TIMEOUT_MS,
);

describe("usage suggestions", () => {
  test(
    "human refusals append a canonical suggestion to stderr",
    async () => {
      const run = await seatdAt(NO_DAEMON_ROOT, ["sendMesage"]);
      expect(run.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("seatd: unknown command sendMesage; did you mean 'send-message'?");

      const flag = await seatdAt(NO_DAEMON_ROOT, ["list", "--jsno"]);
      expect(flag.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(flag.stdout).toBe("");
      expect(flag.stderr).toContain("seatd: unknown option --jsno; did you mean '--json'?");
    },
    FAST_TEST_TIMEOUT_MS,
  );

  test(
    "JSON usage refusals put command and flag suggestions in the stdout envelope",
    async () => {
      const command = await seatdAt(NO_DAEMON_ROOT, ["help", "ls", "--json"]);
      expect(command.exitCode).toBe(EXIT_BAD_INVOCATION);
      const commandEnvelope: unknown = JSON.parse(command.stdout);
      expect(commandEnvelope).toEqual({
        ok: false,
        command: null,
        error: "USAGE",
        reason: "unknown command ls",
        suggestion: "list",
      });
      expect(command.stderr).not.toContain("did you mean");

      const flag = await seatdAt(NO_DAEMON_ROOT, ["start", "a", "--provder", "claude", "--json"]);
      expect(flag.exitCode).toBe(EXIT_BAD_INVOCATION);
      const flagEnvelope: unknown = JSON.parse(flag.stdout);
      expect(flagEnvelope).toEqual({
        ok: false,
        command: "start",
        error: "USAGE",
        reason: "unknown option --provder",
        suggestion: "--provider",
      });
    },
    FAST_TEST_TIMEOUT_MS,
  );
});

test(
  "a final --json after message text reports daemon failures as JSON",
  async () => {
    for (const [spelling, name] of [
      ["sendMessage", "sendMessage"],
      ["send-message", "sendMessage"],
      ["type", "type"],
    ] as const) {
      const run = await seatdAt(NO_DAEMON_ROOT, [spelling, "a", "hello", "--json"]);
      expect(run.exitCode).toBe(EXIT_FAILED);
      expect(jsonOf(run)).toMatchObject({ ok: false, command: name, error: "NO_TOKEN" });
    }
  },
  FAST_TEST_TIMEOUT_MS,
);

describe("seatd-attach", () => {
  test(
    "seatd-attach keeps its own usage and exit 2, whatever seatd's commands are called",
    async () => {
      const bare = await seatdAttachAt(NO_DAEMON_ROOT, []);
      expect(bare.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(bare.stderr).toBe("usage: seatd-attach [--raw] [--safe] <seat>\n");

      // A seat named like a command is still just a seat to attach, which then finds no daemon: exit 1.
      const named = await seatdAttachAt(NO_DAEMON_ROOT, ["list"]);
      expect(named.exitCode).toBe(1);
      expect(named.stderr).toContain("attach:");
    },
    FAST_TEST_TIMEOUT_MS,
  );
});
