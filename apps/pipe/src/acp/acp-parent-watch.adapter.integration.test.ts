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
 * answer for the launcher is the edge: it is the real one until the test makes the host stop answering.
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

test("a named launcher the host stops answering for, behind a wrapper whose pid never changes, is dead: the agents are killed before any cleanup begins, and a command's own group is left running", async () => {
  const ends: End[] = [];
  try {
    const launcherProcess = started(ends, ["sleep", "600"]);
    const agent = started(ends, DEAF_AGENT);
    const command = started(ends, ["sleep", "600"], true);
    const children = createAgyChildren((): void => undefined);
    const sent: string[] = [];
    children.own(held(agent, sent));
    const host = { isAnswering: true };
    /** What the agent had been sent, and whether another could start, when the end's bound was set: cleanup's start. */
    const atCleanup: { sent: readonly string[]; canStartAnother: boolean }[] = [];
    const launcher = launcherWatchOf({
      boundMs: BOUND_MS,
      endWithin: (): void => {
        atCleanup.push({ sent: [...sent], canStartAnother: children.mayStart() });
      },
      endChildren: (): void => children.endAll(),
      log: (): void => undefined,
      parent: watchParent({
        pollMs: POLL_MS,
        ppid: (): number => WRAPPER,
        launcher: identityOf(launcherProcess),
        identity: answeringWhile(host),
      }),
    });

    // The launcher is the very process it said it is, read from the host many times: nothing is ended.
    await Bun.sleep(SETTLE_MS);
    expect(launcher.isGone()).toBe(false);
    expect({ atCleanup, sent, held: children.held() }).toEqual({ atCleanup: [], sent: [], held: 1 });
    expect(isProcessRunning(agent.pid)).toBe(true);

    // The host stops answering for the launcher. Its process is still there, and so is the wrapper's pid.
    host.isAnswering = false;
    await launcher.closing;
    expect(launcher.isGone()).toBe(true);
    expect(isProcessRunning(launcherProcess.pid)).toBe(true);
    // The agent had been killed, and no other could be started, by the time anything that can wait began.
    expect(atCleanup).toEqual([{ sent: ["SIGKILL"], canStartAnother: false }]);
    await agent.exited;
    expect(agent.signalCode).toBe("SIGKILL");
    expect(children.held()).toBe(0);
    // Only the agent was signalled: the command leads a group of its own, and is left as it was.
    expect(sent).toEqual(["SIGKILL"]);
    expect(isProcessRunning(command.pid)).toBe(true);
  } finally {
    endEach(ends);
  }
});
