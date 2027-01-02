import { isThere } from "../acp/_acp-fake-agy-control.adapter.ts";
import { ownGroup } from "../acp/_acp-launch-witness-scene.ts";
import { type End, endEach, ownFolder } from "../acp/_acp-owned-processes.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { ownStateHome } from "./_pipe-state-home.ts";
import { DEFAULT_DRAIN_GRACE_MS } from "./pipe-open-turn.service.ts";

/*
 * A real `seatd-pipe` launcher's scene: a folder of the scene's own for its events and files, and the process group
 * the launcher leads, both ended when the test ends, and by the file's `afterAll` (`endOwned`) when a timed-out test
 * never reached its `finally` (`../acp/_acp-owned-processes.ts`).
 */

/**
 * How long a test of a real launcher may take: the child's own few seconds and the launcher's grace for a stream
 * that has gone silent (`DEFAULT_DRAIN_GRACE_MS`), which the launcher's timer makes it take, with room for a loaded
 * machine. It says how long the product takes, and it ends a hang.
 */
const GRACES_ALLOWED = 10;
const LAUNCHER_LIMIT_MS: number = DEFAULT_DRAIN_GRACE_MS * GRACES_ALLOWED;

/** A group's leader as its end reads it. */
type Leader = Pick<Bun.Subprocess, "pid" | "exitCode" | "signalCode">;

interface LauncherScene {
  readonly folder: string;
  /** A new directory under the scene's folder, for `--events`. */
  readonly events: string;
  /** The launcher's `XDG_STATE_HOME`, removed with the scene. */
  readonly stateHome: string;
  /** Registers the group `child` leads (started `detached`) to be ended with the scene, and returns it. */
  led<Child extends Leader>(child: Child): Child;
  end(): void;
}

async function launcherScene(name: string): Promise<LauncherScene> {
  const folder = `${await realPathOf("/tmp")}/pipe-${name}-${crypto.randomUUID()}`;
  const state = ownStateHome();
  const ends: End[] = [state.remove, ownFolder(folder)];
  return {
    folder,
    events: `${folder}/events`,
    stateHome: state.folder,
    led: <Child extends Leader>(child: Child): Child => {
      ends.push(ownGroup(process, child));
      return child;
    },
    end: (): void => endEach(ends),
  };
}

async function untilSeenToEnd(pid: number): Promise<void> {
  while (isThere(pid)) {
    await Bun.sleep(1);
  }
}

/** The next bytes a process writes on `stream`, which the caller goes on reading. */
async function firstChunk(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const { done, value } = await reader.read();
  reader.releaseLock();
  if (done) {
    throw new Error("the process wrote nothing more");
  }
  return value;
}

export type { LauncherScene };
export { firstChunk, LAUNCHER_LIMIT_MS, launcherScene, untilSeenToEnd };
