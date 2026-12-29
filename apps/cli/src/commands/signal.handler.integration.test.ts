import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { SIGNAL_LEADER_CAPABILITY } from "@seatd/protocol/verb-signal-leader";
import { parseCommandLine } from "../cli/command-line.policy.ts";
import { EXIT, runCli } from "./_pipe-control-cli.ts";

/**
 * `seatd signal` against a real client over a real unix socket: what the daemon receives is the canonical arm of the
 * `signalLeader` verb, and the exit says whether the signal was sent. Only the daemon is a stand-in, one for each run.
 */

function answer(delivery: string): JsonValue {
  return { ok: true, result: { seat: "builder-a", signal: "SIGTERM", delivery } };
}

function run(
  argv: readonly string[],
  options: { readonly reply: JsonValue; readonly capabilities?: readonly string[] },
): ReturnType<typeof runCli> {
  return runCli(argv, {
    reply: options.reply,
    verb: "signalLeader",
    capabilities: options.capabilities ?? [SIGNAL_LEADER_CAPABILITY],
  });
}

describe("signal", () => {
  test("asks for the signal by its full name, and says it was sent only when the daemon says sent", async () => {
    const sent = await run(["signal", "builder-a", "term"], { reply: answer("sent") });
    expect(sent.code).toBe(EXIT.ok);
    expect(sent.asked).toEqual([{ verb: "signalLeader", args: { seat: "builder-a", signal: "SIGTERM" } }]);
    expect(sent.out.join("\n")).toContain("sent SIGTERM to builder-a's leader");

    const json = await run(["signal", "builder-a", "SIGTERM", "--json"], { reply: answer("sent") });
    expect(JSON.parse(json.out[0] ?? "{}")).toEqual({
      ok: true,
      command: "signal",
      result: { seat: "builder-a", signal: "SIGTERM", delivery: "sent" },
    });
  });

  test("any other delivery is exit 4, NOT_SENT, with the delivery in the JSON", async () => {
    // A delivery this client does not know is read as unknown, so it is never taken for a sent signal.
    const read = { gone: "gone", refused: "refused", unknown: "unknown", "from-a-newer-daemon": "unknown" };
    for (const [delivered, delivery] of Object.entries(read)) {
      const notSent = await run(["signal", "builder-a", "TERM", "--json"], { reply: answer(delivered) });
      expect(notSent.code).toBe(EXIT.refused);
      expect(JSON.parse(notSent.out[0] ?? "{}")).toMatchObject({
        ok: false,
        command: "signal",
        error: "NOT_SENT",
        result: { seat: "builder-a", signal: "SIGTERM", delivery },
      });
    }
    const plain = await run(["signal", "builder-a", "TERM"], { reply: answer("unknown") });
    expect(plain.code).toBe(EXIT.refused);
    expect(plain.err.join("\n")).toContain("cannot confirm which process is builder-a's leader");
  });

  test("a seat the daemon does not know is exit 3", async () => {
    const unknown = await run(["signal", "ghost", "TERM"], {
      reply: { ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat: ghost" },
    });
    expect(unknown.code).toBe(EXIT.unknown);
  });

  test("a daemon that does not offer the verb is refused with nothing sent", async () => {
    const old = await run(["signal", "builder-a", "TERM"], { reply: answer("sent"), capabilities: [] });
    expect(old.code).toBe(EXIT.refused);
    expect(old.asked).toEqual([]);
    expect(old.err.join("\n")).toContain("the running daemon is older than this command");
    expect(old.err.join("\n")).toContain("restart it so it runs the installed build");
  });
});

test("signal normalizes offered names with or without SIG and rejects numbers or unsupported names", () => {
  for (const name of ["TERM", "INT", "HUP", "USR1", "USR2", "KILL"]) {
    for (const spelled of [name, `SIG${name}`, name.toLowerCase()]) {
      expect(parseCommandLine({ argv: ["signal", "builder-a", spelled], cwd: "/" })).toMatchObject({
        kind: "run",
        command: { name: "signal", seat: "builder-a", signal: `SIG${name}` },
      });
    }
  }
  for (const signal of ["15", "9", "STOP", "SIGSTOP", "QUIT", "CONT", "TSTP", "WINCH", "bogus", "SIG", ""]) {
    expect(parseCommandLine({ argv: ["signal", "builder-a", signal], cwd: "/" })).toMatchObject({
      kind: "usage",
      command: "signal",
    });
  }
  expect(parseCommandLine({ argv: ["signal", "builder-a"], cwd: "/" })).toMatchObject({
    kind: "usage",
    command: "signal",
  });
});
