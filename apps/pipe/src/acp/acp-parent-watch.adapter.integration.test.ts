import { afterAll, expect, test } from "bun:test";
import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import { hostProcesses } from "../composition/platform.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned, ownChild } from "./_acp-owned-processes.ts";
import { type AgyChild, createAgyChildren } from "./acp-agy-children.adapter.ts";
import type { LauncherIdentity } from "./acp-launcher-identity.policy.ts";
import { launcherWatchOf, watchParent } from "./acp-parent-watch.adapter.ts";

/*
 * What a launcher's death ends and what it leaves, among real processes: a launcher that said which process it is,
 * an agent the translator started, and a command leading a group of its own, as one `agy` ran does. The translator
 * stands behind a wrapper here, so the pid of its parent never changes whatever becomes of the launcher. The host's
 * answer for the launcher is the edge: it is the real one, except while the test makes the host stop answering.
 *
 * Only the host's own word that the launcher is no more ends anything. A host that does not answer says nothing of a
 * launcher that still runs, and nothing under it is ended for that.
 */

afterAll(endOwned);

const POLL_MS = 1;
/** Long enough for many reads of the launcher. */
const SETTLE_MS = 30;
const WRAPPER = 5151;
const BOUND_MS = 4000;
const UNREADABLE: Read<ProcessIdentity> = { kind: "unreadable", reason: "the host did not answer" };
/** Ignores SIGTERM and never ends by itself, as an agent slow to end does: nothing but a kill ends it. */
const DEAF_AGENT = ["sh", "-c", "trap '' TERM; while :; do sleep 0.1; done"];

function started(ends: End[], cmd: readonly string[], isDetached = false): Bun.Subprocess {
  const child = Bun.spawn([...cmd], {
    detached: isDetached,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  ends.push(ownChild(child));
  return child;
}

/** Which life of its pid a process of the test's own is, as the host says it. */
function identityOf(child: Bun.Subprocess): LauncherIdentity {
  const read = hostProcesses()?.identity(child.pid);
  if (read?.kind !== "known") {
    throw new Error("the host did not answer for a process the test started");
  }
  return { pid: child.pid, start: read.value.start };
}

/** A child as the translator holds one, its signals noted as they are sent to the real process. */
function held(child: Bun.Subprocess, sent: string[]): AgyChild {
  return {
    exited: child.exited,
    kill: (signal: "SIGKILL"): void => {
      sent.push(signal);
      child.kill(signal);
    },
  };
}

/** The host's own answer for a pid while it answers, and none once it has stopped. */
function answeringWhile(host: { readonly isAnswering: boolean }): (pid: number) => Read<ProcessIdentity> {
  return (pid: number): Read<ProcessIdentity> => {
    if (!host.isAnswering) {
      return UNREADABLE;
    }
    return hostProcesses()?.identity(pid) ?? UNREADABLE;
  };
}

/** A translator's watch over a real launcher, an agent it holds and a command of that agent's, as the tests read them. */
interface Watched {
  readonly launcherProcess: Bun.Subprocess;
  readonly agent: Bun.Subprocess;
  readonly command: Bun.Subprocess;
  readonly children: ReturnType<typeof createAgyChildren>;
  /** The signals the agent was sent, in order. */
  readonly sent: string[];
  /** What the agent had been sent, and whether another could start, when the end's bound was set: cleanup's start. */
  readonly atCleanup: { sent: readonly string[]; canStartAnother: boolean }[];
  readonly lines: string[];
  readonly host: { isAnswering: boolean };
  readonly launcher: ReturnType<typeof launcherWatchOf>;
}

function watched(ends: End[]): Watched {
  const launcherProcess = started(ends, ["sleep", "600"]);
  const agent = started(ends, DEAF_AGENT);
  const command = started(ends, ["sleep", "600"], true);
  const children = createAgyChildren((): void => undefined);
  const sent: string[] = [];
  children.own(held(agent, sent));
  const host = { isAnswering: true };
  const atCleanup: { sent: readonly string[]; canStartAnother: boolean }[] = [];
  const lines: string[] = [];
  const log = (line: string): void => {
    lines.push(line);
  };
  const launcher = launcherWatchOf({
    boundMs: BOUND_MS,
    endWithin: (): void => {
      atCleanup.push({ sent: [...sent], canStartAnother: children.mayStart() });
    },
    endChildren: (): void => children.endAll(),
    log,
    parent: watchParent({
      pollMs: POLL_MS,
      ppid: (): number => WRAPPER,
      launcher: identityOf(launcherProcess),
      identity: answeringWhile(host),
      log,
    }),
  });
  return { launcherProcess, agent, command, children, sent, atCleanup, lines, host, launcher };
}

test("a named launcher the host stops answering for while it still runs, behind a wrapper whose pid never changes, is not dead: no agent is ended, another may start, and nothing is closed, while the host is silent and once it answers again", async () => {
  const ends: End[] = [];
  try {
    const scene = watched(ends);
    const { launcher, agent, children } = scene;
    await Bun.sleep(SETTLE_MS);
    expect(launcher.isGone()).toBe(false);

    // The host stops answering for the launcher, for many reads. Its process is still there.
    scene.host.isAnswering = false;
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(scene.launcherProcess.pid)).toBe(true);
    expect(launcher.isGone()).toBe(false);
    expect({ atCleanup: scene.atCleanup, sent: scene.sent, held: children.held() }).toEqual({
      atCleanup: [],
      sent: [],
      held: 1,
    });
    expect(children.mayStart()).toBe(true);
    expect(isProcessRunning(agent.pid)).toBe(true);
    expect(scene.lines).toEqual([
      "seatd-pipe: the launcher could not be read (the host did not answer); it is not taken for gone, and is read again",
    ]);

    // It answers again, for the same life of the same pid: the session goes on as it was.
    scene.host.isAnswering = true;
    await Bun.sleep(SETTLE_MS);
    expect(launcher.isGone()).toBe(false);
    expect(scene.sent).toEqual([]);
    expect(isProcessRunning(agent.pid)).toBe(true);
    expect(isProcessRunning(scene.command.pid)).toBe(true);
  } finally {
    endEach(ends);
  }
});

/** What a launcher's death did, read once the session was told to close and the agent was seen to end. */
async function endedByDeath(scene: Watched): Promise<Record<string, unknown>> {
  await scene.launcher.closing;
  await scene.agent.exited;
  return {
    isGone: scene.launcher.isGone(),
    atCleanup: scene.atCleanup,
    agentEndedBy: scene.agent.signalCode,
    held: scene.children.held(),
    sent: scene.sent,
    isCommandRunning: isProcessRunning(scene.command.pid),
    said: scene.lines.at(-1),
  };
}

/**
 * The agent had been killed, and no other could be started, by the time anything that can wait began; and only the
 * agent was signalled: the command leads a group of its own, and is left as it was.
 */
const ENDED_BY_DEATH = {
  isGone: true,
  atCleanup: [{ sent: ["SIGKILL"], canStartAnother: false }],
  agentEndedBy: "SIGKILL",
  held: 0,
  sent: ["SIGKILL"],
  isCommandRunning: true,
  said: "seatd-pipe: the launcher is gone; closing the session",
};

test("a named launcher that dies is dead once the host says there is no such process: the agents are killed before any cleanup begins, and a command's own group is left running", async () => {
  const ends: End[] = [];
  try {
    const scene = watched(ends);
    await Bun.sleep(SETTLE_MS);
    expect(scene.launcher.isGone()).toBe(false);
    expect({ atCleanup: scene.atCleanup, sent: scene.sent, held: scene.children.held() }).toEqual({
      atCleanup: [],
      sent: [],
      held: 1,
    });

    scene.launcherProcess.kill("SIGKILL");
    await scene.launcherProcess.exited;
    expect(await endedByDeath(scene)).toEqual(ENDED_BY_DEATH);
  } finally {
    endEach(ends);
  }
});

test("a named launcher that dies while the host does not answer for it ends nothing until the host answers, and is dead in the read that says there is no such process", async () => {
  const ends: End[] = [];
  try {
    const scene = watched(ends);
    await Bun.sleep(SETTLE_MS);
    scene.host.isAnswering = false;
    await Bun.sleep(SETTLE_MS);
    scene.launcherProcess.kill("SIGKILL");
    await scene.launcherProcess.exited;
    await Bun.sleep(SETTLE_MS);
    // It is gone, and nothing says so yet: nothing is ended on a read that was not answered.
    expect(scene.launcher.isGone()).toBe(false);
    expect(scene.sent).toEqual([]);

    scene.host.isAnswering = true;
    expect(await endedByDeath(scene)).toEqual(ENDED_BY_DEATH);
  } finally {
    endEach(ends);
  }
});
