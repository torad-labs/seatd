import { describe, expect, test } from "bun:test";
import {
  type CliRun,
  EXIT_BAD_INVOCATION,
  EXIT_FAILED,
  jsonOf,
  NO_DAEMON_ROOT,
  seatdAt,
  seatdAttachAt,
} from "./_cli.ts";
import { FAST_TEST_TIMEOUT_MS, SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";

/** Bad invocations, `--help`, and `seatd-attach`'s own usage, none of which reach a daemon. See `_cli.ts`. */

interface BadInvocation {
  readonly args: readonly string[];
  readonly stderr: string;
}

const SEND_MESSAGE_USAGE = /^usage: seatd (?:send-message|sendMessage) /u;

const BAD_INVOCATIONS: readonly BadInvocation[] = [
  { args: ["frobnicate"], stderr: "seatd: unknown command frobnicate" },
  { args: ["start"], stderr: "seatd: missing <seat>" },
  { args: ["declare", "builder-a"], stderr: "seatd: declare needs --provider" },
  { args: ["sendKey", "builder-a"], stderr: "seatd: missing <key>" },
  { args: ["stop", "a", "b"], stderr: "seatd: unexpected argument b" },
  { args: ["start", "a", "--bogus"], stderr: "seatd: unknown option --bogus" },
  { args: ["attach"], stderr: "seatd: missing <seat>" },
];

function runBadInvocation(invocation: BadInvocation): Promise<{ invocation: BadInvocation; run: CliRun }> {
  return seatdAt(NO_DAEMON_ROOT, invocation.args).then((run) => ({ invocation, run }));
}

describe("bad invocations", () => {
  test(
    "each prints a reason and the usage to stderr, exits 2, and never reaches a daemon",
    async () => {
      const results = await Promise.all(BAD_INVOCATIONS.map(runBadInvocation));

      for (const { invocation, run } of results) {
        const { args, stderr } = invocation;
        expect({ args, exitCode: run.exitCode }).toEqual({ args, exitCode: EXIT_BAD_INVOCATION });
        expect(run.stdout).toBe("");
        expect(run.stderr).toContain(stderr);
        expect(run.stderr).toContain("usage: seatd");
      }
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "under --json a bad invocation is also a JSON refusal on stdout",
    async () => {
      const run = await seatdAt(NO_DAEMON_ROOT, ["--json", "start"]);

      expect(run.exitCode).toBe(EXIT_BAD_INVOCATION);
      const envelope: unknown = JSON.parse(run.stdout);
      expect(envelope).toEqual({
        ok: false,
        command: "start",
        error: "USAGE",
        reason: "missing <seat>",
        suggestion: null,
      });
      expect(run.stderr).toContain("usage: seatd start");
    },
    FAST_TEST_TIMEOUT_MS,
  );
});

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

describe("help and seatd-attach", () => {
  test(
    "help for either command spelling prints the same topic usage on stdout",
    async () => {
      const run = await seatdAt(NO_DAEMON_ROOT, ["help", "send-message"]);
      const legacy = await seatdAt(NO_DAEMON_ROOT, ["help", "sendMessage"]);

      expect(run.exitCode).toBe(0);
      expect(run.stdout).toMatch(SEND_MESSAGE_USAGE);
      expect(run.stderr).toBe("");
      expect(legacy).toEqual(run);
    },
    FAST_TEST_TIMEOUT_MS,
  );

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
