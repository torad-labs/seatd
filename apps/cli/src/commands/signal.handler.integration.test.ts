import { describe, expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { SIGNAL_LEADER_CAPABILITY } from "@seatd/protocol/verb-signal-leader";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { parseCommandLine } from "../cli/command-line.policy.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { signalCommand } from "./signal.handler.ts";

/**
 * `seatd signal` against a real client over a real unix socket: what the daemon receives is the canonical arm of the
 * `signalLeader` verb, and the exit says whether the signal was sent. Only the daemon is a stand-in, one for each run.
 */

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);

interface Run {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
  /** The arguments of each `signalLeader` the daemon received, in order. */
  readonly received: readonly JsonObject[];
}

function answer(delivery: string): JsonValue {
  return { ok: true, result: { seat: "builder-a", signal: "SIGTERM", delivery } };
}

async function run(
  argv: readonly string[],
  options: { readonly reply: JsonValue; readonly capabilities?: readonly string[] },
): Promise<Run> {
  const line = parseCommandLine({ argv, cwd: "/" });
  if (line.kind !== "run" || line.command.name !== "signal") {
    throw new Error(`the line is not a signal: ${JSON.stringify(line)}`);
  }
  const { command } = line;
  const received: JsonObject[] = [];
  const daemon = startDaemon(
    (request: JsonObject): JsonValue => {
      if (isJsonObjectValue(request.args)) {
        received.push(request.args);
      }
      return options.reply;
    },
    { verb: "signalLeader", capabilities: options.capabilities ?? [SIGNAL_LEADER_CAPABILITY] },
  );
  try {
    const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
    if (!opened.ok) {
      throw new Error(`the client did not connect: ${opened.error.reason}`);
    }
    const client = opened.value;
    const out: string[] = [];
    const err: string[] = [];
    const output: Output = {
      out: (text: string): void => {
        out.push(text);
      },
      err: (text: string): void => {
        err.push(text);
      },
    };
    const context: CommandContext = {
      client,
      report: { command: "signal", isJson: line.options.isJson, output, looks: PLAIN_LOOKS },
      environment: { env: {}, cwd: "/", isStdinTty: false, output, readStdin: async () => "" },
    };
    try {
      return { code: await signalCommand(command, context), out, err, received };
    } finally {
      client.close();
    }
  } finally {
    daemon.stop();
  }
}

describe("signal", () => {
  test("asks for the signal by its full name, and says it was sent only when the daemon says sent", async () => {
    const sent = await run(["signal", "builder-a", "term"], { reply: answer("sent") });
    expect(sent.code).toBe(EXIT_CODE.ok);
    expect(sent.received).toEqual([{ seat: "builder-a", signal: "SIGTERM" }]);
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
      expect(notSent.code).toBe(EXIT_CODE.refused);
      expect(JSON.parse(notSent.out[0] ?? "{}")).toMatchObject({
        ok: false,
        command: "signal",
        error: "NOT_SENT",
        result: { seat: "builder-a", signal: "SIGTERM", delivery },
      });
    }
    const plain = await run(["signal", "builder-a", "TERM"], { reply: answer("unknown") });
    expect(plain.code).toBe(EXIT_CODE.refused);
    expect(plain.err.join("\n")).toContain("cannot confirm which process is builder-a's leader");
  });

  test("a seat the daemon does not know is exit 3", async () => {
    const unknown = await run(["signal", "ghost", "TERM"], {
      reply: { ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat: ghost" },
    });
    expect(unknown.code).toBe(EXIT_CODE.unknown);
  });

  test("a daemon that does not offer the verb is refused with nothing sent", async () => {
    const old = await run(["signal", "builder-a", "TERM"], { reply: answer("sent"), capabilities: [] });
    expect(old.code).toBe(EXIT_CODE.refused);
    expect(old.received).toEqual([]);
    expect(old.err.join("\n")).toContain("the running daemon is older than this command");
    expect(old.err.join("\n")).toContain("restart it so it runs the installed build");
  });
});

describe("signal's command line", () => {
  test("a number, or a name that is not offered, is a usage failure and nothing is sent", () => {
    for (const signal of [
      "15",
      "9",
      "STOP",
      "SIGSTOP",
      "QUIT",
      "CONT",
      "TSTP",
      "WINCH",
      "bogus",
      "SIG",
      "",
    ]) {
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

  test("every offered signal is accepted with or without SIG, in any case", () => {
    for (const name of ["TERM", "INT", "HUP", "USR1", "USR2", "KILL"]) {
      for (const spelled of [name, `SIG${name}`, name.toLowerCase()]) {
        expect(parseCommandLine({ argv: ["signal", "builder-a", spelled], cwd: "/" })).toMatchObject({
          kind: "run",
          command: { name: "signal", seat: "builder-a", signal: `SIG${name}` },
        });
      }
    }
  });
});
