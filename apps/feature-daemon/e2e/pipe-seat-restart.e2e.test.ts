import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { awaitDelivery, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { childEnvironment, LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { type BootedDaemon, claudeTranscriptPath, type DaemonHome, unwrap } from "./_harness.ts";
import { absolute, memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
import { DESKTOP_FIRST } from "./_pipe-desktop.ts";

/*
 * A planned restart of seatd under live Claude Desktop sessions (32-pipe-seats.md section 4), as at 22:48 on
 * November 23, 2026: each session is a real `seatd-pipe` process running the Claude Code stand-in (_pipe-claude.ts),
 * one of them in the middle of a turn. The daemon stops as the service does, handing its seats on, and a new daemon
 * starts over the same home. Meanwhile Desktop keeps writing. Every seat is held again by the same process, every line
 * Desktop wrote reached its program once and in order, the program's output reached Desktop through the launcher, and
 * a person's turn sent to each seat through the new daemon went in once.
 */

const PIPE_ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const STAND_IN = Bun.fileURLToPath(new URL("./_pipe-claude.ts", import.meta.url));
const EXECUTABLE = "755";
const SESSIONS = 3;
const MID_TURN = '{"type":"stand_in","do":"startTurn"}';
const END_TURN = '{"type":"stand_in","do":"endTurn"}';
const WHILE_AWAY = '{"type":"user","message":{"role":"user","content":"written while seatd was away"}}';
const HIS_WORDS = "Carry on after the restart";
const NEVER_ASKED = "has never asked for input";
/** One tick past adoption on the manual clock, so a turn sent after the restart is strictly after `startedAt`. */
const AFTER_START_MS = 1;

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);

interface Session {
  readonly seat: string;
  readonly desktop: Bun.Subprocess<"pipe", "pipe", "pipe">;
  write(line: string): Promise<void>;
}

/** A program named `claude`, so Claude's profile and its turn line are its own, that runs the stand-in. */
async function claudeAt(dir: string, args: readonly string[]): Promise<string> {
  const path = `${dir}/claude`;
  const quoted = [process.execPath, STAND_IN, ...args].map((word) => `'${word}'`).join(" ");
  await Bun.write(path, `#!/bin/sh\nexec ${quoted}\n`);
  await Bun.spawn(["chmod", EXECUTABLE, path]).exited;
  return path;
}

/** Desktop's start of Code session `index`: `seatd-pipe` runs the stand-in as seat `desk-<index>`, its session named. */
async function desktopSession(home: DaemonHome, index: number): Promise<Session> {
  const seat = `desk-${index}`;
  const sessionId = `5e55a0f0-0000-4000-8000-00000000000${index}`;
  const workDir = `${home.dir}/work-${index}`;
  const transcriptHome = `${home.dir}/harness-home`;
  await Bun.spawn(["mkdir", "-p", workDir, transcriptHome]).exited;
  const transcript = claudeTranscriptPath({ transcriptHome, workDir, sessionId });
  const program = await claudeAt(`${workDir}/.bin`, [
    `${transcriptHome}/.claude/sessions`,
    transcript,
    sessionId,
  ]);
  const hostSession = [
    "CLAUDE_CODE_HOST_SESSION_ID",
    `local_2c9c7404-6835-4311-8fff-b11ab2550f0${index}`,
  ] as const;
  const desktop = Bun.spawn([process.execPath, PIPE_ENTRY, "--name", seat, "--", program], {
    cwd: workDir,
    env: childEnvironment({ env: [hostSession] }, home.rootDir),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.add(() => {
    desktop.kill();
  });
  const write = async (line: string): Promise<void> => {
    desktop.stdin.write(`${line}\n`);
    await desktop.stdin.flush();
  };
  await write(DESKTOP_FIRST);
  return { seat, desktop, write };
}

/** The pid each session's seat runs, once every one of them is listed running as a pipe seat. */
function pidsListed(daemon: BootedDaemon, sessions: readonly Session[]): Promise<readonly number[]> {
  return awaitValue(
    daemon,
    async () => {
      const rows = unwrap(await daemon.host.list()).seats;
      const pids = sessions.map(
        (session) => rows.find((row: SeatRow) => row.seat === session.seat && row.isPipe)?.pid,
      );
      if (pids.every((pid) => pid !== undefined && pid > 0)) {
        return pids.map(Number);
      }
    },
    { what: "every Desktop session's pipe seat running" },
  );
}

/** His words as a person's own turn to the seat, sent again while its launcher has not asked the new daemon yet. */
function turnTo(daemon: BootedDaemon, seat: string): Promise<string> {
  return awaitValue(
    daemon,
    async () => {
      const sent = unwrap(
        await daemon.host.sendMessage({ seat, text: HIS_WORDS, delivery: "terminal", verbatim: true }),
      );
      const row = await awaitDelivery(daemon, sent.messageId, {
        states: ["actuated", "confirmed", "unverifiable", "failed"],
      });
      // A turn no launcher asked for failed with nothing written, so sending it again cannot write it twice.
      if (row.state === "failed" && row.failureReason?.includes(NEVER_ASKED) === true) {
        return;
      }
      return row.state;
    },
    { what: `the turn to ${seat} taken by its launcher` },
  );
}

/** Everything the stand-in read, in order, from what Desktop received on the launcher's output once it closed. */
async function readBy(
  session: Session,
): Promise<{ readonly code: number; readonly read: readonly string[] }> {
  await session.desktop.stdin.end();
  const [code, stdout] = await Promise.all([
    session.desktop.exited,
    new Response(session.desktop.stdout).text(),
  ]);
  const read = stdout
    .trim()
    .split("\n")
    .map((answer) => JSON.parse(answer))
    .filter((answer) => answer.type === "read")
    .map((answer) => String(answer.line));
  return { code, read };
}

test(
  "every Desktop session is held again across a planned restart, its input and output carried, and a turn goes in once",
  async () => {
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const options = { transcriptHomeDir: absolute(`${home.dir}/harness-home`) };
    const first = await rig.bootOver(home, holder, options);
    const sessions = await Promise.all(
      Array.from({ length: SESSIONS }, (_unused, index) => desktopSession(home, index + 1)),
    );
    const pidsBefore = await pidsListed(first, sessions);
    const [midTurn] = sessions;
    await midTurn?.write(MID_TURN);

    await first.stop();
    await Promise.all(sessions.map((session) => session.write(WHILE_AWAY)));
    const second = await rig.bootOver(home, holder, options);

    expect(await pidsListed(second, sessions)).toEqual(pidsBefore);
    second.root.clock.advance(AFTER_START_MS);
    for (const session of sessions) {
      expect(["actuated", "confirmed"]).toContain(await turnTo(second, session.seat));
    }
    await midTurn?.write(END_TURN);

    const hisTurn = `{"type":"user","message":{"role":"user","content":${JSON.stringify(HIS_WORDS)}},"parent_tool_use_id":null,"priority":"next"}`;
    const ended = await Promise.all(sessions.map(readBy));
    expect(ended[0]).toEqual({ code: 0, read: [DESKTOP_FIRST, MID_TURN, WHILE_AWAY, hisTurn, END_TURN] });
    for (const other of ended.slice(1)) {
      expect(other).toEqual({ code: 0, read: [DESKTOP_FIRST, WHILE_AWAY, hisTurn] });
    }
  },
  LONG_TEST_TIMEOUT_MS,
);
