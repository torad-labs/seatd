import { describe, expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { CommandContext } from "../cli/command-context.types.ts";
import { type ParsedCommand, parseCommandLine } from "../cli/command-line.policy.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { PLAIN_LOOKS } from "../style/_plain-look.ts";
import { TOKEN } from "./_attach-run-fixtures.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { sink } from "./_messaging-run-fixtures.ts";
import { sendKeysCommand, typeCommand } from "./keyboard.handler.ts";

/**
 * `sendKeys` and `type` against a real client over a real unix socket: what reaches the seat's terminal is
 * what the stand-in daemon's `write` received. Each test keeps one keyboard stream across commands.
 */

const ESCAPE = "\u001b";
const C1_CSI = "\u009b";

interface Run {
  readonly code: number;
  readonly err: readonly string[];
  /** What each `write` so far typed into the seat, in order. */
  readonly typed: readonly string[];
}

/** Runs the parsed keyboard command over a client of its own to the daemon at `socketPath`. */
async function runAgainst(input: {
  readonly socketPath: string;
  readonly command: ParsedCommand;
  readonly stdin: string;
}): Promise<Omit<Run, "typed">> {
  const { socketPath, command, stdin } = input;
  const opened = await createSeatdClient({ socketPath, token: TOKEN });
  if (!opened.ok) {
    throw new Error(`the client did not connect: ${opened.error.reason}`);
  }
  const client = opened.value;
  const { err, output } = sink();
  const context: CommandContext = {
    client,
    report: { command: command.name, isJson: false, output, looks: PLAIN_LOOKS },
    environment: { env: {}, cwd: "/", isStdinTty: false, output, readStdin: async () => stdin },
  };
  try {
    let code: number;
    if (command.name === "sendKeys") {
      code = await sendKeysCommand(command, context);
    } else if (command.name === "type") {
      code = await typeCommand(command, context);
    } else {
      throw new Error(`not a keyboard command: ${command.name}`);
    }
    return { code, err };
  } finally {
    client.close();
  }
}

/** Each command opens its own client; the same seat sees the entire byte stream. */
function keyboard(): {
  run(argv: readonly string[], stdin?: string): Promise<Run>;
  [Symbol.dispose](): void;
} {
  const typed: string[] = [];
  const daemon = startDaemon(
    ({ args }) => {
      if (isJsonObjectValue(args) && typeof args.bytes === "string") {
        typed.push(args.bytes);
      }
      return { ok: true, result: {} };
    },
    { verb: "write", capabilities: [] },
  );
  return {
    async run(argv: readonly string[], stdin = ""): Promise<Run> {
      const line = parseCommandLine({ argv, cwd: "/" });
      if (line.kind !== "run") {
        throw new Error(`the line did not parse: ${JSON.stringify(line)}`);
      }
      const ran = await runAgainst({ socketPath: daemon.socketPath, command: line.command, stdin });
      return { ...ran, typed: [...typed] };
    },
    [Symbol.dispose]: daemon.stop,
  };
}

describe("sendKeys", () => {
  test("types each key in order and nothing after them, so Escape alone reaches the seat alone", async () => {
    using seat = keyboard();
    const escaped = await seat.run(["sendKeys", "builder-a", "Escape"]);
    expect(escaped.code).toBe(EXIT_CODE.ok);
    expect(escaped.typed).toEqual([ESCAPE]);

    const walked = await seat.run(["sendKeys", "builder-a", "Down", "Down", "Enter"]);
    expect(walked.code).toBe(EXIT_CODE.ok);
    expect(walked.typed).toEqual([ESCAPE, `${ESCAPE}[B${ESCAPE}[B\r`]);
  });
});

describe("type", () => {
  test("only --enter submits words or a bracketed stdin paste, after all their bytes", async () => {
    using seat = keyboard();
    const typed = await seat.run(["type", "builder-a", "/compact", "keep", "the", "plan"]);
    expect(typed.code).toBe(EXIT_CODE.ok);
    expect(typed.typed).toEqual(["/compact keep the plan"]);
    const entered = await seat.run(["type", "builder-a", "--enter", "continue"]);
    expect(entered.code).toBe(EXIT_CODE.ok);
    const pasted = await seat.run(
      ["type", "builder-a", "--paste", "--enter", "-"],
      "first line\nsegunda linha é",
    );
    expect(pasted.code).toBe(EXIT_CODE.ok);
    expect(pasted.typed).toEqual([
      "/compact keep the plan",
      "continue\r",
      `${ESCAPE}[200~first line\nsegunda linha é${ESCAPE}[201~\r`,
    ]);
  });

  test("a paste holding the paste's end marker, or no text at all, is refused and types nothing", async () => {
    using seat = keyboard();
    const { run } = seat;
    const marked = await run(["type", "builder-a", "--paste", "-"], `early${ESCAPE}[201~rest`);
    expect(marked.code).toBe(EXIT_CODE.usage);
    expect(marked.typed).toEqual([]);
    expect(marked.err.join("\n")).toContain("paste end marker");

    const markedC1 = await run(["type", "builder-a", "--paste", "-"], `early${C1_CSI}0201~rest`);
    expect(markedC1.code).toBe(EXIT_CODE.usage);
    expect(markedC1.typed).toEqual([]);
    expect(markedC1.err.join("\n")).toContain("paste end marker");

    const markedVtSmuggled = await run(
      ["type", "builder-a", "--paste", "-"],
      `early${ESCAPE}[\u007f201;1~rest`,
    );
    expect(markedVtSmuggled.code).toBe(EXIT_CODE.usage);
    expect(markedVtSmuggled.typed).toEqual([]);
    expect(markedVtSmuggled.err.join("\n")).toContain("paste end marker");

    const empty = await run(["type", "builder-a", "-"], "");
    expect(empty.code).toBe(EXIT_CODE.usage);
    expect(empty.typed).toEqual([]);
    expect(empty.err.join("\n")).toContain("empty");
  });
});
