import { describe, expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { statusCommand } from "./inspect.handler.ts";

/**
 * `status` against a real client over a real unix socket. Only the daemon is a stand-in, a few lines that
 * answer the handshake and the status verb with the reply the scenario gives. Integration tests run side by
 * side, so every run starts its own daemon on its own socket and ends it itself.
 */

/** A seat or host token is 64 hex digits long. */
const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);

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
      const out: string[] = [];
      const err: string[] = [];
      const output: Output = {
        out: (line: string): void => {
          out.push(line);
        },
        err: (line: string): void => {
          err.push(line);
        },
      };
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

function removeInspectionRoot(root: string): void {
  const removed = Bun.spawnSync(["rm", "-rf", "--", root]);
  if (removed.exitCode !== 0) {
    throw new Error(removed.stderr.toString());
  }
}

// Terminal consumers need process identity and styled prompt evidence without owning a terminal transport.
async function runTerminalInspection(
  command: string,
  reply: JsonValue,
  isJson: boolean,
): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-inspection-cli.XXXXXX"]);
  if (made.exitCode !== 0) {
    throw new Error(made.stderr.toString());
  }
  const root = made.stdout.toString().trim();
  const daemon = startDaemon(reply, { verb: command, root });
  const argv = [command, "builder-a", "--root", root];
  if (isJson) {
    argv.push("--json");
  }
  const out: string[] = [];
  const err: string[] = [];
  try {
    const code = await runSeatd({
      argv,
      environment: {
        env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
        cwd: "/",
        isStdinTty: false,
        output: {
          out: (line: string): void => {
            out.push(line);
          },
          err: (line: string): void => {
            err.push(line);
          },
        },
        readStdin: async () => "",
      },
    });
    return { code, out, err };
  } finally {
    daemon.stop();
    removeInspectionRoot(root);
  }
}

/** A seatInfo reply with every field, what the seat runs and who started it last. */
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
};

describe("terminal inspection commands", () => {
  test("styled screens preserve terminal style evidence and expose their plain-frame identity", async () => {
    const controlEscape = "\u001b";
    const text = `${controlEscape}[2mRetrying${controlEscape}[0m\n`;
    const reply = { ok: true, result: { text, hash: "frame-one" } };
    const structured = await runTerminalInspection("readStyledScreen", reply, true);
    expect(structured.code).toBe(OK_EXIT);
    expect(structured.err).toEqual([]);
    expect(structured.out.map((line) => JSON.parse(line))).toEqual([
      {
        ok: true,
        command: "readStyledScreen",
        result: { text, hash: "frame-one" },
      },
    ]);
    const plain = await runTerminalInspection("readStyledScreen", reply, false);
    expect(plain.code).toBe(OK_EXIT);
    // Machine JSON retains style bytes; human output follows the existing terminal-control protection.
    const escaped = "\\u001b";
    expect(plain.out).toEqual([`${escaped}[2mRetrying${escaped}[0m\n`]);
  });

  test("seatInfo retains process and viewer identity and rejects incomplete evidence", async () => {
    const result = SEAT_INFO_REPLY;
    const run = await runTerminalInspection("seatInfo", { ok: true, result }, true);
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
      true,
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

describe("status", () => {
  test("a reply of sources this build knows is printed under them, and exits 0", async () => {
    const run = await runStatus({ ok: true, result: KNOWN_STATUS }, false);

    expect(run.code).toBe(OK_EXIT);
    expect(panelRows(run.out)).toContain("process      pid 1234, running  [process]");
    expect(panelRows(run.out)).toContain("screen       9f2c  [screen]");
    expect(run.err).toEqual([]);
  });
});

describe("status from a daemon newer than this build", () => {
  test("prints every source it does not know as unknown, ignores the fields it does not read, and exits 0 as it does for a known one", async () => {
    const run = await runStatus({ ok: true, result: NEWER_STATUS }, false);

    expect(run.code).toBe(OK_EXIT);
    const rows = panelRows(run.out);
    for (const row of [
      "process      pid 1234, running  [unknown]",
      "screen       9f2c  [unknown]",
      "episode      none  [unknown]",
      "declaration  unknown  [unknown]",
      "last         [unknown]",
      "    $ ls",
    ]) {
      expect(rows).toContain(row);
    }
    expect(run.err).toEqual([]);
  });

  test("is unknown under --json too, and the one line is an ok result without the fields it does not read", async () => {
    const run = await runStatus({ ok: true, result: NEWER_STATUS }, true);

    expect(run.code).toBe(OK_EXIT);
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

  test("still fails as a protocol break when a source is missing, which a newer daemon does not make unknown", async () => {
    const { screenSource: _left, ...withoutScreenSource } = NEWER_STATUS;
    const run = await runStatus({ ok: true, result: withoutScreenSource }, true);

    expect(run.code).toBe(UNREADABLE_EXIT);
    expect(run.out.map((line) => JSON.parse(line))).toEqual([
      { ok: false, command: "status", error: "PROTOCOL", reason: "reply has no valid screenSource" },
    ]);
  });
});
