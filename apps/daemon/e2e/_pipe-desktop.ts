import { awaitValue } from "./_awaits.ts";
import { bootWithWorkDir, childEnvironment, PIPE_ENTRY } from "./_cli.ts";
import type { FleetDaemon, FleetWorld } from "./_fleet.ts";
import { claudeTranscriptPath, scriptOf, unwrap } from "./_harness.ts";
import { connectInbox, type InboxSocket } from "./_inbox-socket.ts";

/*
 * Claude Desktop's side of a pipe seat, for the e2e tests: `seatd-pipe` runs the Claude Code stand-in
 * (_pipe-claude.ts) as seat `desk`, the test writes Desktop's lines to its input, and reads what the stand-in read
 * and wrote.
 */

const STAND_IN = Bun.fileURLToPath(new URL("./_pipe-claude.ts", import.meta.url));
const DESKTOP_FIRST =
  '{"type":"control_request","request_id":"desktop-1","request":{"subtype":"initialize"}}';
const START_TURN = '{"type":"stand_in","do":"startTurn"}';
const END_TURN = '{"type":"stand_in","do":"endTurn"}';
/** Owner may read, write and run it; the rest may read and run it. */
const EXECUTABLE = "755";

interface DesktopScene {
  /** The daemon whose root the launcher connects to. */
  readonly daemon: Pick<FleetDaemon, "home">;
  readonly workDir: string;
  readonly transcriptHome: string;
  readonly events?: string;
  /** The name the launcher gives the seat. Default: `desk`. */
  readonly seat?: string;
}

interface DesktopSession {
  readonly process: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly transcript: string;
  /** Writes one of Desktop's lines to the session's input. */
  write(line: string): Promise<void>;
  /** Closes the session's input, as Desktop closing the session, and answers everything the stand-in wrote out. */
  end(): Promise<{ readonly code: number; readonly stdout: string }>;
}

/** A program named `claude`, so Claude's profile is its own, that runs the stand-in. */
async function claudeAt(dir: string, args: readonly string[]): Promise<string> {
  const path = `${dir}/claude`;
  const quoted = [process.execPath, STAND_IN, ...args].map((word) => `'${word}'`).join(" ");
  await Bun.write(path, `#!/bin/sh\nexec ${quoted}\n`);
  await Bun.spawn(["chmod", EXECUTABLE, path]).exited;
  return path;
}

/** The environment naming the Desktop session that started the seat, when it is named. */
function hostSessionEnv(hostSession: string | undefined): ReadonlyArray<readonly [string, string]> {
  if (hostSession === undefined) {
    return [];
  }
  return [["CLAUDE_CODE_HOST_SESSION_ID", hostSession]];
}

/**
 * Desktop's start of a Code session in a pipe seat, with Desktop's first line written. `hostSession`, a `local_…` id,
 * is the Desktop session that started it, as Desktop names it in the environment; absent, the seat has none.
 */
async function desktopSession(
  scene: DesktopScene,
  sessionId: string,
  hostSession?: string,
): Promise<DesktopSession> {
  const { daemon, workDir, transcriptHome } = scene;
  const transcript = claudeTranscriptPath({ transcriptHome, workDir, sessionId });
  const program = await claudeAt(`${workDir}/.bin`, [
    `${transcriptHome}/.claude/sessions`,
    transcript,
    sessionId,
  ]);
  const options = ["--name", scene.seat ?? "desk"];
  if (scene.events !== undefined) {
    options.push("--events", scene.events);
  }
  const desktop = Bun.spawn([process.execPath, PIPE_ENTRY, ...options, "--", program], {
    cwd: workDir,
    env: childEnvironment({ env: hostSessionEnv(hostSession) }, daemon.home.rootDir),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const write = async (line: string): Promise<void> => {
    desktop.stdin.write(`${line}\n`);
    await desktop.stdin.flush();
  };
  await write(DESKTOP_FIRST);
  return {
    process: desktop,
    transcript,
    write,
    end: async (): Promise<{ readonly code: number; readonly stdout: string }> => {
      await desktop.stdin.end();
      const [code, stdout] = await Promise.all([desktop.exited, new Response(desktop.stdout).text()]);
      return { code, stdout };
    },
  };
}

/** The inbox the daemon has opened for this Desktop launch, not a prior terminal of the same name. */
function desktopInbox(daemon: Parameters<typeof awaitValue>[0]): Promise<string> {
  return awaitValue(
    daemon,
    async () =>
      unwrap(await daemon.host.list()).seats.find((row) => row.seat === "desk" && row.isPipe)?.inbox,
    { what: "the inbox of the pipe seat" },
  );
}

/** A Desktop session over a daemon of its own, and a connection to its seat's inbox. */
interface InboxScene {
  readonly daemon: FleetDaemon;
  readonly desktop: DesktopSession;
  readonly inbox: InboxSocket;
}

/** Boots a daemon with a Desktop session, `hostSession` its Desktop id, and connects to the seat's inbox. */
async function desktopInboxScene(
  world: FleetWorld,
  sessionId: string,
  hostSession?: string,
): Promise<InboxScene> {
  const booted = await bootWithWorkDir(world, { scriptFor: scriptOf([]), execPolicy: "any" });
  const { daemon } = booted;
  const desktop = await desktopSession(booted, sessionId, hostSession);
  world.onCleanup(() => {
    desktop.process.kill();
  });
  const inbox = await connectInbox(await desktopInbox(daemon));
  world.onCleanup(() => inbox.close());
  return { daemon, desktop, inbox };
}

/** The records the stand-in wrote to its transcript, parsed. */
async function transcriptRecords(path: string): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return [];
  }
  return (await file.text())
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

/**
 * Starts a turn of Desktop's own and waits until the session is in it. Desktop's line and a message from the inbox
 * reach the session by two ways, so one sent before then can come first, find the session idle and never be held.
 */
async function startDesktopTurn(
  daemon: Parameters<typeof awaitValue>[0],
  desktop: DesktopSession,
): Promise<void> {
  await desktop.write(START_TURN);
  await awaitValue(
    daemon,
    async (): Promise<true | undefined> => {
      const records = await transcriptRecords(desktop.transcript);
      return records.some((record) => record.type === "user") || undefined;
    },
    { what: "the turn Desktop started" },
  );
}

/** The lines the stand-in read, in order, parsed, from what it wrote out. */
function linesRead(stdout: string): readonly Readonly<Record<string, unknown>>[] {
  return linesReadAt(stdout).map(({ line }) => line);
}

/** The lines the stand-in read, in order, parsed, each with when it read it. */
function linesReadAt(
  stdout: string,
): readonly { readonly at: number; readonly line: Readonly<Record<string, unknown>> }[] {
  return stdout
    .trim()
    .split("\n")
    .map((answer) => JSON.parse(answer))
    .filter((answer) => answer.type === "read")
    .map((answer) => ({ at: Number(answer.at), line: JSON.parse(answer.line) }));
}

export type { DesktopSession, InboxScene };
export {
  DESKTOP_FIRST,
  desktopInbox,
  desktopInboxScene,
  desktopSession,
  END_TURN,
  linesRead,
  linesReadAt,
  START_TURN,
  startDesktopTurn,
  transcriptRecords,
};
