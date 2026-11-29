import { describe, expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { type ParsedCommand, parseCommandLine } from "../cli/command-line.policy.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { type KeyboardDaemon, startKeyboardDaemon } from "./_stand-in-keyboard-daemon.ts";
import { sendKeysCommand, typeCommand } from "./keyboard.handler.ts";

/**
 * `sendKeys` and `type` against a real client over a real unix socket: what reaches the seat's terminal is
 * what the stand-in daemon's `write` received. Only the daemon is a stand-in. Integration tests run side by
 * side, so every run starts its own daemon and ends it itself.
 */

/** A seat or host token is 64 hex digits long. */
const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const ESCAPE = "\u001b";
const C1_CSI = "\u009b";

interface Run {
  readonly code: number;
  readonly err: readonly string[];
  /** What each `write` typed into the seat, in order. */
  readonly typed: readonly string[];
}

/** Runs the parsed keyboard command against `daemon` over a client of its own. */
async function runAgainst(input: {
  readonly daemon: KeyboardDaemon;
  readonly command: ParsedCommand;
  readonly stdin: string;
}): Promise<Run> {
  const { daemon, command, stdin } = input;
  const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
  if (!opened.ok) {
    throw new Error(`the client did not connect: ${opened.error.reason}`);
  }
  const client = opened.value;
  const err: string[] = [];
  const output: Output = {
    out: (): void => undefined,
    err: (text: string): void => {
      err.push(text);
    },
  };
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
    return { code, err, typed: daemon.writes.map((written) => written.bytes) };
  } finally {
    client.close();
  }
}

/** Parses `argv` as a person would type it and runs the keyboard command it names against a daemon of its own. */
async function run(argv: readonly string[], stdin = ""): Promise<Run> {
  const line = parseCommandLine({ argv, cwd: "/" });
  if (line.kind !== "run") {
    throw new Error(`the line did not parse: ${JSON.stringify(line)}`);
  }
  const daemon = startKeyboardDaemon();
  try {
    return await runAgainst({ daemon, command: line.command, stdin });
  } finally {
    daemon.stop();
  }
}

describe("sendKeys", () => {
  test("types each key in order and nothing after them, so Escape alone reaches the seat alone", async () => {
    const escaped = await run(["sendKeys", "builder-a", "Escape"]);
    expect(escaped.code).toBe(EXIT_CODE.ok);
    expect(escaped.typed).toEqual([ESCAPE]);

    const walked = await run(["sendKeys", "builder-a", "Down", "Down", "Enter"]);
    expect(walked.code).toBe(EXIT_CODE.ok);
    expect(walked.typed).toEqual([`${ESCAPE}[B${ESCAPE}[B\r`]);
  });

  test("a line naming no key, or a word that is no key, is a usage failure", () => {
    expect(parseCommandLine({ argv: ["sendKeys", "builder-a"], cwd: "/" })).toMatchObject({
      kind: "usage",
      command: "sendKeys",
      reason: "missing <key>",
    });
    const unknown = parseCommandLine({ argv: ["sendKeys", "builder-a", "Escape", "Shout"], cwd: "/" });
    if (unknown.kind !== "usage") {
      throw new Error(`a word that is no key was accepted: ${JSON.stringify(unknown)}`);
    }
    expect(unknown.command).toBe("sendKeys");
    expect(unknown.reason).toStartWith("unknown key Shout");
  });
});

describe("type", () => {
  test("types the words as they are, with no Enter unless asked", async () => {
    const typed = await run(["type", "builder-a", "/compact", "keep", "the", "plan"]);
    expect(typed.code).toBe(EXIT_CODE.ok);
    expect(typed.typed).toEqual(["/compact keep the plan"]);

    const entered = await run(["type", "builder-a", "--enter", "continue"]);
    expect(entered.code).toBe(EXIT_CODE.ok);
    expect(entered.typed).toEqual(["continue\r"]);
  });

  test("--paste wraps the text from stdin in one bracketed paste, and keeps text outside ASCII as it is", async () => {
    const pasted = await run(["type", "builder-a", "--paste", "--enter", "-"], "first line\nsegunda linha é");
    expect(pasted.code).toBe(EXIT_CODE.ok);
    expect(pasted.typed).toEqual([`${ESCAPE}[200~first line\nsegunda linha é${ESCAPE}[201~\r`]);
  });

  test("a paste holding the paste's end marker, or no text at all, is refused and types nothing", async () => {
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
  });
});
