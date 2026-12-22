import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import {
  bootWithWorkDir,
  type CliRun,
  childEnvironment,
  jsonOf,
  LONG_TEST_TIMEOUT_MS,
  seatd,
} from "./_cli.ts";
import { createFleetWorld, type FleetDaemon } from "./_fleet.ts";
import { claudeTranscriptPath, drive, scriptOf } from "./_harness.ts";

/*
 * A person's own turn into a Claude Code session Claude Desktop runs (32-pipe-seats.md): Desktop's input goes
 * through `seatd-pipe` to the program unchanged, `seatd sendMessage --verbatim` puts his words in between Desktop's
 * lines as the line Desktop writes for a message, and the session's transcript confirms them (November 20,
 * 2026: a person's words from their app reach a Desktop session as their own turn).
 */

const PIPE_ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const STAND_IN = Bun.fileURLToPath(new URL("./_pipe-claude.ts", import.meta.url));
const SESSION = "5e55a0f0-0000-4000-8000-000000000001";
const HIS_WORDS = "Ship it tonight, then tell me when it's live on the box";
const DESKTOP_FIRST =
  '{"type":"control_request","request_id":"desktop-1","request":{"subtype":"initialize"}}';
/** Owner may read, write and run it; the rest may read and run it. */
const EXECUTABLE = "755";
/**
 * Desktop's line for a message sent while a turn runs, his words in place: what the program reads for his turn.
 * `priority: "next"` has Claude Code take it at the turn's next tool call, as it takes Desktop's own, rather than
 * hold it until the whole turn ends (November 21, 2026: app messages sat until the turn ended).
 */
const HIS_TURN = `{"type":"user","message":{"role":"user","content":${JSON.stringify(HIS_WORDS)}},"parent_tool_use_id":null,"priority":"next"}`;
/** Why a turn fails, with nothing written, while the seat is still coming up. */
const NOT_UP: ReadonlySet<unknown> = new Set([
  "pipe seat: the seat's launcher has never asked for input, so it carries none",
  "pipe seat: the seat runs no process",
  "pipe seat: the turn was sent to another session of the seat, or while none ran, so it is not this session's",
]);
/** Claude Desktop's id for the Code session it starts the launcher for, set in the launcher's environment. */
const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";

const world = createFleetWorld();
afterEach(world.runAll);

/** A program named `claude`, so Claude's profile is its own, that runs the stand-in. */
async function claudeAt(dir: string, args: readonly string[]): Promise<string> {
  const path = `${dir}/claude`;
  const quoted = [process.execPath, STAND_IN, ...args].map((word) => `'${word}'`).join(" ");
  await Bun.write(path, `#!/bin/sh\nexec ${quoted}\n`);
  await Bun.spawn(["chmod", EXECUTABLE, path]).exited;
  return path;
}

/**
 * Whether the session has begun: Claude Code keeps its record from its start, before it reads a line. A turn sent
 * before then goes to a session no transcript is known for yet, so its row can honestly end only unverifiable; the
 * turns here are a person's into a running session. On a loaded Mac the stand-in starts long after its launcher asks.
 */
function hasRecord(recordsDir: string): true | undefined {
  try {
    if (new Bun.Glob("*.json").scanSync({ cwd: recordsDir }).next().done === false) {
      return true;
    }
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  return undefined;
}

/** Desktop's start of a Code session: `seatd-pipe` runs the stand-in as seat `desk`, and Desktop's first line goes in. */
async function desktopSession(
  scene: { readonly daemon: FleetDaemon; readonly workDir: string; readonly transcriptHome: string },
  env: ReadonlyArray<readonly [string, string]>,
): Promise<Bun.Subprocess<"pipe", "pipe", "pipe">> {
  const { daemon, workDir, transcriptHome } = scene;
  const transcript = claudeTranscriptPath({ transcriptHome, workDir, sessionId: SESSION });
  const program = await claudeAt(`${workDir}/.bin`, [
    `${transcriptHome}/.claude/sessions`,
    transcript,
    SESSION,
  ]);
  const desktop = Bun.spawn([process.execPath, PIPE_ENTRY, "--name", "desk", "--", program], {
    cwd: workDir,
    env: childEnvironment({ env }, daemon.home.rootDir),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  desktop.stdin.write(`${DESKTOP_FIRST}\n`);
  await desktop.stdin.flush();
  await awaitValue(daemon, () => hasRecord(`${transcriptHome}/.claude/sessions`), {
    what: "the session's record",
  });
  return desktop;
}

/** His words as a verbatim turn to the seat `address` names, sent again until the seat is up and its launcher asks. */
function turnTo(daemon: FleetDaemon, address: string): Promise<CliRun> {
  // Until the seat is up it is unknown, and until its program runs and its launcher asks a turn fails, unwritten.
  return awaitValue(
    daemon,
    async () => {
      const run = await drive(
        daemon.root,
        seatd(daemon, ["--json", "sendMessage", address, "--verbatim", "--wait"], { stdin: HIS_WORDS }),
      );
      const { result } = jsonOf(run);
      if (result === undefined || NOT_UP.has(result.failureReason)) {
        return;
      }
      return run;
    },
    { what: "the turn taken by the seat's launcher" },
  );
}

test(
  "a verbatim turn reaches a Desktop session between Desktop's lines, as Desktop's own message line, and is confirmed",
  async () => {
    // As installed: any program may run in a seat; allowlisting is opt-in (the PTY server contract).
    const { daemon, workDir, transcriptHome } = await bootWithWorkDir(world, {
      scriptFor: scriptOf([]),
      execPolicy: "any",
    });
    const desktop = await desktopSession({ daemon, workDir, transcriptHome }, []);
    const sent = await turnTo(daemon, "desk");
    expect(jsonOf(sent).result).toMatchObject({ state: "confirmed", text: HIS_WORDS });
    await desktop.stdin.end();
    const [code, stdout] = await Promise.all([desktop.exited, new Response(desktop.stdout).text()]);
    expect(code).toBe(0);
    const read = stdout
      .trim()
      .split("\n")
      .map((answer) => JSON.parse(answer).line);
    expect(read).toEqual([DESKTOP_FIRST, HIS_TURN]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "the Desktop session that started a seat is listed and described with it, and its id reaches the seat until it ends",
  async () => {
    const { daemon, workDir, transcriptHome } = await bootWithWorkDir(world, {
      scriptFor: scriptOf([]),
      execPolicy: "any",
    });
    const desktop = await desktopSession({ daemon, workDir, transcriptHome }, [
      ["CLAUDE_CODE_HOST_SESSION_ID", DESKTOP_SESSION],
    ]);
    const sent = await turnTo(daemon, DESKTOP_SESSION);
    expect(jsonOf(sent).result).toMatchObject({ state: "confirmed", text: HIS_WORDS });
    const listed = jsonOf(await seatd(daemon, ["--json", "list"])).result?.seats;
    expect(listed).toEqual([
      expect.objectContaining({ seat: "desk", io: "pipe", hostSession: DESKTOP_SESSION }),
    ]);
    const described = jsonOf(await seatd(daemon, ["--json", "seatInfo", "desk"]));
    expect(described.result).toMatchObject({ seat: "desk", hostSession: DESKTOP_SESSION });
    const status = jsonOf(await seatd(daemon, ["--json", "status", DESKTOP_SESSION]));
    expect(status.ok).toBe(true);
    await desktop.stdin.end();
    expect(await desktop.exited).toBe(0);
    // The seat leaves with its session, and the id names no seat after it.
    const gone = await awaitValue(
      daemon,
      async () => {
        const run = jsonOf(await seatd(daemon, ["--json", "status", DESKTOP_SESSION]));
        if (run.ok === false) {
          return run;
        }
      },
      { what: "the session's id naming no seat" },
    );
    expect(gone.error).toBe("UNKNOWN_SEAT");
  },
  LONG_TEST_TIMEOUT_MS,
);
