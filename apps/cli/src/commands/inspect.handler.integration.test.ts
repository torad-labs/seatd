import { describe, expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { CommandContext } from "../cli/command-context.types.ts";
import { PLAIN_LOOKS } from "../style/_plain-look.ts";
import { TOKEN } from "./_attach-run-fixtures.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { sink } from "./_messaging-run-fixtures.ts";
import { runCli } from "./_pipe-control-cli.ts";
import { statusCommand } from "./inspect.handler.ts";

/**
 * `status` against a real client over a real unix socket. Only the daemon is a stand-in, a few lines that
 * answer the handshake and the status verb with the reply the scenario gives. Integration tests run side by
 * side, so every run starts its own daemon on its own socket and ends it itself.
 */

/** What `status` exits with when it read a reply, and when the reply could not be read. */
const OK_EXIT = 0;
const UNREADABLE_EXIT = 4;
/** A status panel row's left border, and the padding and border at its right. */
const PANEL_LEFT = /^│ /u;
const PANEL_RIGHT = / *│$/u;

const KNOWN_STATUS: JsonObject = {
  seat: "builder-a",
  process: { pid: 1234, hasExited: false, exitCode: null, signal: null },
  processSource: "process",
  screen: { hash: "9f2c" },
  screenSource: "screen",
  episode: null,
  episodeSource: "none",
  declaration: null,
  declarationSource: "none",
  lastAssistant: { text: "$ ls", source: "screen" },
};

/** What a newer daemon might answer: a source no build here knows in every section, and fields it adds. */
const NEWER_STATUS: JsonObject = {
  ...KNOWN_STATUS,
  process: { pid: 1234, hasExited: false, exitCode: null, signal: null, cpuMillis: 9 },
  processSource: "supervisor",
  screenSource: "tmux",
  episodeSource: "ledger",
  declarationSource: "remote",
  lastAssistant: { text: "$ ls", source: "memory", confidence: 0.4 },
  addedLater: true,
};

async function runStatus(
  statusReply: JsonValue,
  isJson: boolean,
): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
  const daemon = startDaemon(statusReply);
  try {
    const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
    if (!opened.ok) {
      throw new Error(`the client did not connect: ${opened.error.reason}`);
    }
    const client = opened.value;
    try {
      const { out, err, output } = sink();
      const context: CommandContext = {
        client,
        report: { command: "status", isJson, output, looks: PLAIN_LOOKS },
        environment: { env: {}, cwd: "/", isStdinTty: false, output, readStdin: async () => "" },
      };
      return { code: await statusCommand({ name: "status", seat: "builder-a" }, context), out, err };
    } finally {
      client.close();
    }
  } finally {
    daemon.stop();
  }
}

// Terminal consumers need process identity and styled prompt evidence without owning a terminal transport.
function runTerminalInspection(
  command: "readStyledScreen" | "seatInfo",
  reply: JsonValue,
  options: readonly string[] = [],
): ReturnType<typeof runCli> {
  return runCli([command, "builder-a", ...options], {
    reply,
    verb: command,
    capabilities: ["seat-info", "styled-screen"],
  });
}

/** A seatInfo reply of a seat whose program changed scope, with what the seat runs and who started it. */
const SEAT_INFO_REPLY = {
  seat: "builder-a",
  state: "live",
  pid: 1234,
  exitCode: null,
  signal: null,
  foreground: { pid: 1235, command: "program" },
  viewers: 2,
  remainsOnExit: true,
  outputLog: null,
  launch: {
    argv: ["/usr/bin/claude", "--print", "review"],
    isArgvCut: false,
    workDir: "/w",
    requester: "seat:lead-a",
    startedAt: 1_795_000_000_000,
  },
  changedScope: true,
};

describe("terminal inspection commands", () => {
  test("styled screens preserve terminal style evidence and expose their plain-frame identity", async () => {
    const controlEscape = "\u001b";
    const text = `${controlEscape}[2mRetrying${controlEscape}[0m\n`;
    const reply = { ok: true, result: { text, hash: "frame-one" } };
    const structured = await runTerminalInspection("readStyledScreen", reply, ["--json"]);
    expect(structured.code).toBe(OK_EXIT);
    expect(structured.err).toEqual([]);
    expect(structured.out.map((line) => JSON.parse(line))).toEqual([
      {
        ok: true,
        command: "readStyledScreen",
        result: { text, hash: "frame-one" },
      },
    ]);
    const plain = await runTerminalInspection("readStyledScreen", reply);
    expect(plain.code).toBe(OK_EXIT);
    // Machine JSON retains style bytes; human output follows the existing terminal-control protection.
    const escaped = "\\u001b";
    expect(plain.out).toEqual([`${escaped}[2mRetrying${escaped}[0m\n`]);
  });

  test("seatInfo retains process and viewer identity and rejects incomplete evidence", async () => {
    const result = SEAT_INFO_REPLY;
    const run = await runTerminalInspection("seatInfo", { ok: true, result }, ["--json"]);
    expect(run.code).toBe(OK_EXIT);
    expect(run.err).toEqual([]);
    expect(run.out.map((line) => JSON.parse(line))).toEqual([
      {
        ok: true,
        command: "seatInfo",
        result,
      },
    ]);
    const incomplete = await runTerminalInspection(
      "seatInfo",
      {
        ok: true,
        result: { seat: "builder-a", pid: 1234 },
      },
      ["--json"],
    );
    expect(incomplete.code).toBe(UNREADABLE_EXIT);
    expect(incomplete.out.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ ok: false, command: "seatInfo", error: "PROTOCOL" }),
    ]);
  });
});

/** The rows inside the status panel, without its borders and the padding to its right edge. */
function panelRows(lines: readonly string[]): string[] {
  return lines.map((line) => line.replace(PANEL_LEFT, "").replace(PANEL_RIGHT, ""));
}

describe("status from a daemon newer than this build", () => {
  test("JSON and panel report future sources as unknown, omitting unrecognized fields", async () => {
    const reply = { ok: true, result: NEWER_STATUS };
    const human = await runStatus(reply, false);
    expect(human.code).toBe(OK_EXIT);
    expect(panelRows(human.out.slice(1, -1))).toEqual([
      "process      pid 1234, running  [unknown]",
      "screen       9f2c  [unknown]",
      "episode      none  [unknown]",
      "declaration  unknown  [unknown]",
      "last         [unknown]",
      "    $ ls",
    ]);
    expect(human.err).toEqual([]);
    const run = await runStatus(reply, true);
    expect(run.code).toBe(human.code);
    expect(run.err).toEqual([]);
    expect(run.out.map((line) => JSON.parse(line))).toEqual([
      {
        ok: true,
        command: "status",
        result: {
          seat: "builder-a",
          process: { pid: 1234, hasExited: false, exitCode: null, signal: null },
          processSource: "unknown",
          screen: { hash: "9f2c" },
          screenSource: "unknown",
          episode: null,
          episodeSource: "unknown",
          declaration: null,
          declarationSource: "unknown",
          lastAssistant: { text: "$ ls", source: "unknown" },
          work: null,
          launch: null,
        },
      },
    ]);
  });
});
