import { createLaunchWitness, type LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * The launch witnesses of a `seatd-pipe --acp` process, one for each `agy` connection it starts. Nothing a call does
 * or ends, in the foreground or as a task, takes its launch back: a witness lives exactly as long as its connection.
 * A connection that is replaced (its `agy` died, or the conversation was resumed under the same id) must not leave its
 * records where the next connection's shims read them, and a shim of the old `agy`, started late, must find nothing
 * of the new one's. So each connection has a folder, shims and hook of its own (`createLaunchWitness`), which its
 * connection ends, and no connection ever reads another's.
 *
 * A witness is made for the environment its `agy` is started with, which is not the translator's: SessionStart's hooks
 * may have changed `PATH` or the runtime folders. Its shims stand in front of the shells that environment finds, so
 * the same `PATH` that finds a shell for `agy` finds the one the shim runs, and a shell that environment lacks has no
 * shim.
 */

interface ConnectionWitnesses {
  /**
   * A witness for one connection about to start with `env`, the environment its `agy` is given (the translator's own
   * when none is said); none when no folder could be made. The connection ends it.
   */
  start(env?: Readonly<Record<string, string | undefined>>): LaunchWitness | undefined;
  /** Ends every witness still open, synchronously, for a process that is exiting. */
  closeAll(): void;
}

function createConnectionWitnesses(options: {
  /** The translator's own environment: what a connection started with no other is witnessed for. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The hook refuses `agy`'s native `schedule`, which the session runs itself. */
  readonly isScheduleDenied: boolean;
  log(line: string): void;
}): ConnectionWitnesses {
  const open = new Set<LaunchWitness>();
  return {
    start: (env: Readonly<Record<string, string | undefined>> = options.env): LaunchWitness | undefined => {
      const made = createLaunchWitness({ ...options, env });
      if (made === undefined) {
        return undefined;
      }
      const witness: LaunchWitness = {
        ...made,
        close: (): void => {
          open.delete(witness);
          made.close();
        },
      };
      open.add(witness);
      return witness;
    },
    closeAll: (): void => {
      for (const witness of [...open]) {
        witness.close();
      }
    },
  };
}

export type { ConnectionWitnesses };
export { createConnectionWitnesses };
