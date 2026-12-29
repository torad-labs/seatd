import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readFleetReply } from "@seatd/protocol/fleet";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { absolute } from "#kernel/_seat-names.ts";
import { awaitDelivery, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { fleetTask } from "./_fleet-verb.ts";
import { type BootedDaemon, type DaemonHome, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
import { DESKTOP_FIRST, type DesktopSession, desktopSession, END_TURN, START_TURN } from "./_pipe-desktop.ts";
import { turnTo } from "./_pipe-turn.ts";

/*
 * A planned restart of seatd under live Claude Desktop sessions, as at 22:48 on November 23, 2026: each session is a
 * real `seatd-pipe` process running the Claude Code stand-in (_pipe-claude.ts), one of them in the middle of a turn.
 * The daemon stops as the service does, handing its seats on, and a new daemon starts over the same home. Meanwhile
 * Desktop keeps writing. Every seat is held again by the same process, every line Desktop wrote reached its program
 * once and in order, the program's output reached Desktop through the launcher, and a person's turn sent to each seat
 * through the new daemon went in once.
 */

const SESSIONS = 3;
const WHILE_AWAY = '{"type":"user","message":{"role":"user","content":"written while seatd was away"}}';
const HIS_WORDS = "Carry on after the restart";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);

interface Session extends DesktopSession {
  readonly seat: string;
}

/** Desktop's start of Code session `index` as seat `desk-<index>`, its session named. */
async function startSession(home: DaemonHome, index: number): Promise<Session> {
  const seat = `desk-${index}`;
  const workDir = `${home.dir}/work-${index}`;
  const transcriptHome = `${home.dir}/harness-home`;
  await Bun.spawn(["mkdir", "-p", workDir, transcriptHome]).exited;
  const session = await desktopSession(
    { daemon: { home }, workDir, transcriptHome, seat },
    `5e55a0f0-0000-4000-8000-00000000000${index}`,
    `local_2c9c7404-6835-4311-8fff-b11ab2550f0${index}`,
  );
  cleanups.add(() => {
    session.process.kill();
  });
  return { ...session, seat };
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

/** Everything the stand-in read, in order, from what Desktop received on the launcher's output once it closed. */
async function readBy(
  session: Session,
): Promise<{ readonly code: number; readonly read: readonly string[] }> {
  const { code, stdout } = await session.end();
  const read = stdout
    .trim()
    .split("\n")
    .map((answer) => JSON.parse(answer))
    .filter((answer) => answer.type === "read")
    .map((answer) => String(answer.line));
  return { code, read };
}

const assignment = {
  action: "assign",
  id: "resume",
  seat: "desk-1",
  goal: "review",
  criteria: "ci",
} as const;
const show = { action: "show", id: assignment.id, attempt: 1 } as const;

test(
  "every Desktop session is held again across a planned restart, its input and output carried, and a turn goes in once",
  async () => {
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const options = { transcriptHomeDir: absolute(`${home.dir}/harness-home`) };
    const first = await rig.bootOver(home, holder, options);
    const sessions = await Promise.all(
      Array.from({ length: SESSIONS }, (_unused, index) => startSession(home, index + 1)),
    );
    const pidsBefore = await pidsListed(first, sessions);
    const [midTurn] = sessions;
    const assigned = await fleetTask(first.host, assignment);
    await midTurn?.write(START_TURN);

    await first.stop();
    await Promise.all(sessions.map((session) => session.write(WHILE_AWAY)));
    const second = await rig.bootOver(home, holder, options);

    expect(await pidsListed(second, sessions)).toEqual(pidsBefore);
    const restored = await fleetTask(second.host, show);
    expect(restored).toMatchObject({ recovery: "reconnected", deliverySeatId: assigned.seatId });
    expect(restored.seatId).not.toBe(assigned.seatId);
    const adopted = unwrap(await second.host.list()).seats.find((row) => row.seat === "desk-1");
    expect(adopted?.id).toBe(restored.seatId);
    for (const session of sessions) {
      await turnTo(second, { seat: session.seat, words: HIS_WORDS });
    }
    await midTurn?.write(END_TURN);

    const hisTurn = `{"type":"user","message":{"role":"user","content":${JSON.stringify(HIS_WORDS)}},"parent_tool_use_id":null,"priority":"next"}`;
    const ended = await Promise.all(sessions.map(readBy));
    expect(ended[0]).toEqual({ code: 0, read: [DESKTOP_FIRST, START_TURN, WHILE_AWAY, hisTurn, END_TURN] });
    const exited = await awaitValue(
      second,
      async () => {
        const task = await fleetTask(second.host, show);
        if (task.recovery === "exited") {
          return task;
        }
      },
      { what: "the adopted worker's observed exit" },
    );
    expect(exited).toMatchObject({ state: "assigned", seatId: assigned.seatId });
    for (const other of ended.slice(1)) {
      expect(other).toEqual({ code: 0, read: [DESKTOP_FIRST, WHILE_AWAY, hisTurn] });
    }
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "queued input survives an outbox cycle before the same launcher re-registers",
  async () => {
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const options = { transcriptHomeDir: absolute(`${home.dir}/harness-home`) };
    const first = await rig.bootOver(home, holder, options);
    const session = await startSession(home, 1);
    const pids = await pidsListed(first, [session]);
    const assigned = await fleetTask(first.host, assignment);
    const address = unwrap(await first.host.list()).seats[0]?.id;
    if (address === undefined) {
      throw new Error("missing episode");
    }
    const sent = unwrap(
      await first.host.sendMessage({
        seat: address,
        text: HIS_WORDS,
        delivery: "terminal",
        verbatim: true,
      }),
    );
    expect(sent.state).toBe("queued");
    await first.stop();
    process.kill(session.process.pid, "SIGSTOP");
    const pumpIntervalMs = 1000;
    let second: BootedDaemon;
    try {
      second = await rig.bootOver(home, holder, options);
      second.root.clock.advance(pumpIntervalMs);
      expect(unwrap(await second.host.list()).seats).toHaveLength(0);
      const interrupted = { state: "assigned", seatId: assigned.seatId, recovery: "interrupted" };
      expect(await fleetTask(second.host, show)).toMatchObject(interrupted);
      expect(
        unwrap(await second.host.call("fleet", { args: { action: "snapshot" }, read: readFleetReply })),
      ).toMatchObject({ tasks: [interrupted] });
      expect(unwrap(await second.host.deliveryStatus(sent.messageId)).state).toBe("queued");
    } finally {
      process.kill(session.process.pid, "SIGCONT");
    }
    expect(await pidsListed(second, [session])).toEqual(pids);
    expect(await fleetTask(second.host, show)).toMatchObject({
      recovery: "reconnected",
      deliverySeatId: assigned.seatId,
    });
    const row = await awaitDelivery(second, sent.messageId, { states: ["actuated", "confirmed", "failed"] });
    expect(row.failureReason).toBeUndefined();
    expect(["actuated", "confirmed"]).toContain(row.state);
    const ended = await readBy(session);
    expect(ended.read.filter((line) => line.includes(HIS_WORDS))).toHaveLength(1);
  },
  LONG_TEST_TIMEOUT_MS,
);
