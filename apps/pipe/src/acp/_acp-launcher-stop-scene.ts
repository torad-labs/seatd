import { stopOutgoingChild } from "../pipe/pipe-child-stop.service.ts";
import type { ChildExit, PipeChild } from "../pipe/pipe-run.types.ts";
import { type Killer, waitFor } from "./_acp-owned-processes.ts";
import { isPidAliveOnError } from "./acp-error.policy.ts";

/*
 * The parts of `acp-launcher-stop.adapter.integration.test.ts` that stand beside the translator: the launcher's own
 * stop of it, and the SessionEnd and SessionStart hooks it is given.
 *
 * The translator starts a hook, not the test, so the test holds no handle on it. The hook holds itself to the test
 * instead: it runs while the test's lease file exists and leaves when the file is gone, so a hook started at any time,
 * before the test learned its pid or after the test ended, is over once the test's folder is removed (`holdingHook`).
 * Nothing is signalled to a pid a hook wrote of itself; the test only asks whether that group is still there.
 */

function isGroupAlive(host: Killer, pid: number): boolean {
  try {
    host.kill(-pid, 0);
    return true;
  } catch (error: unknown) {
    return isPidAliveOnError(error);
  }
}

/** The translator as the launcher holds its child: its input, how it ended, and a signal for it. */
function launcherChildOf(child: Bun.Subprocess<"pipe", "ignore", "ignore">): PipeChild {
  return {
    pid: child.pid,
    input: {
      write: (bytes: Uint8Array): void => {
        child.stdin.write(bytes);
      },
      end: async (): Promise<void> => {
        await child.stdin.end();
      },
    },
    exited: child.exited.then((code): ChildExit => {
      const signal = child.signalCode;
      if (signal === null) {
        return { code, signal: undefined };
      }
      return { code: undefined, signal: String(signal) };
    }),
    signal: (signal: string): void => {
      if (
        (signal === "SIGTERM" || signal === "SIGKILL") &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        child.kill(signal);
      }
    },
  };
}

/** Stops the translator as the launcher does: how it ended, and what the launcher said about the stop. */
async function stopAsLauncher(
  child: Bun.Subprocess<"pipe", "ignore", "ignore">,
): Promise<{ readonly exit: ChildExit; readonly said: readonly string[] }> {
  const said: string[] = [];
  const exit = await stopOutgoingChild(
    {
      sleep: (ms: number): Promise<void> => Bun.sleep(ms),
      err: (line: string): void => {
        said.push(line);
      },
    },
    launcherChildOf(child),
  );
  return { exit, said };
}

type Translator = Bun.Subprocess<"pipe", "ignore", "ignore">;

function isEnded(child: Translator): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** The lease a hook runs under: the test's folder holds it, and removing the folder ends every hook that read it. */
function leaseOf(root: string): string {
  return `${root}/lease`;
}

/**
 * What a hook the translator starts runs: it writes its pid whole (a file that exists is complete) and then holds on,
 * as a slow hook does, for as long as the test's lease is there. A hook that outlives its translator's kill is not
 * ended by anything in the test but the lease.
 */
function holdingHook(root: string, pidFile: string): string {
  return [
    `echo $$ > '${pidFile}.part'`,
    `mv '${pidFile}.part' '${pidFile}'`,
    `while [ -e '${leaseOf(root)}' ]; do sleep 1; done`,
  ].join("; ");
}

/** A hook's group gone: a reap is not part of a stop, so nothing but the runner's timeout bounds it. */
async function waitHookGone(host: Killer, pid: number): Promise<void> {
  await waitFor(
    () => !isGroupAlive(host, pid),
    "the hook's group gone",
    () => false,
  );
}

export type { Translator };
export { holdingHook, isEnded, leaseOf, stopAsLauncher, waitHookGone };
