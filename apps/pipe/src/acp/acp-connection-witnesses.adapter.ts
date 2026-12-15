import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { removeRowSync, writeRowSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import { hostBootId, hostPidDomain, hostProcesses } from "../composition/platform.ts";
import { createRuntimeFolders, type RuntimeFolders } from "./acp-carried-launches.adapter.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { type FolderSession, isRecordableRow, ownerTextOf, rowTextOf } from "./acp-carried-records.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import {
  createLaunchWitness,
  type Generations,
  type LaunchWitness,
  processGenerations,
  runtimeRootsOf,
} from "./acp-launch-witness.adapter.ts";
import type { CarriedLaunches } from "./acp-session-deps.types.ts";
import type { WitnessedRow } from "./acp-task-lifecycle.types.ts";

/*
 * The launch witnesses of a `seatd-pipe --acp` process, one for each `agy` connection it starts. A connection that
 * is replaced (its `agy` died, or the conversation was resumed under the same id) must not leave its records where
 * the next connection's shims read them, and a shim of the old `agy`, started late, must find nothing of the new
 * one's. So each connection has a folder, shims and hook of its own (`createLaunchWitness`), and no connection ever
 * reads another's.
 *
 * A command can outlive the connection it was started on: its `agy` died, the conversation was cleared, the launcher
 * was closed. Closing a connection therefore removes what only a running connection needs (the hook and the shims)
 * and keeps the folder's records while Desktop is still shown a row for one of its commands, so that the row can be
 * told what became of the command and can stop it (`acp-carried-launches.adapter.ts`). A folder that records no row
 * is removed whole, as before. A translator that starts for the same session takes over what an earlier one left
 * (`takeOver`).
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
  /** Ends every witness still open and lets go of every folder kept, synchronously, for a process that is exiting. */
  closeAll(): void;
  /**
   * Takes over what an earlier translator of `asked`'s session left, once, before the first connection starts. What
   * was left of other sessions that nobody can use is swept after; `swept` settles when that is done, and never fails.
   */
  takeOver(asked: AskedSession): { readonly swept: Promise<void> };
  /** The commands that outlived their connection, in the folders this process holds. */
  readonly carried: CarriedLaunches;
}

interface ConnectionWitnessesOptions {
  /** The translator's own environment: what a connection started with no other is witnessed for. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The hook refuses `agy`'s native `schedule`, which the session runs itself. */
  readonly isScheduleDenied: boolean;
  /** The session the translator runs, written on each folder; none of either id when it is not said. */
  readonly session?: FolderSession | undefined;
  /** The generations of this translator's connections; the process's own unless given. */
  readonly generations?: Generations | undefined;
  /** The host's process reads, pid space and boot; the platform's own unless given. */
  facts?(): ProcessFacts | undefined;
  readonly host?: { readonly pidDomain: string | undefined; readonly bootId: string | undefined } | undefined;
  /** The translator's own process as a folder's holder; read from the host unless given. */
  readonly self?: { readonly pid: number; readonly start: string } | undefined;
  log(line: string): void;
}

const NO_SESSION: FolderSession = { id: undefined, hostSessionId: undefined };

/** The witness of one connection with its rows recorded in its folder, and its folder retired when it closes. */
function recordingWitness(
  made: LaunchWitness,
  how: {
    readonly runtime: RuntimeFolders;
    readonly open: Set<string>;
    log(line: string): void;
  },
): LaunchWitness {
  const { runtime, open } = how;
  const { dir, generation } = made;
  const guarded = (what: string, write: () => void): void => {
    if (!open.has(dir) || runtime.holder === undefined) {
      return;
    }
    try {
      write();
    } catch (error: unknown) {
      how.log(`seatd-pipe: a row's record could not be ${what} (${describeError(error)})`);
    }
  };
  return {
    ...made,
    noteRow: (row: WitnessedRow): void =>
      guarded("written", (): void => {
        if (isRecordableRow(row.rowId)) {
          runtime.remember(row.rowId, row.description);
          writeRowSync(dir, row.rowId, rowTextOf({ ...row, generation }));
        }
      }),
    noteRowEnded: (rowId: string): void =>
      guarded("removed", (): void => {
        if (isRecordableRow(rowId)) {
          removeRowSync(dir, rowId);
        }
      }),
    close: (): void => {
      if (open.delete(dir)) {
        runtime.retire(dir);
      }
    },
  };
}

function createConnectionWitnesses(options: ConnectionWitnessesOptions): ConnectionWitnesses {
  const generations = options.generations ?? processGenerations;
  const session = options.session ?? NO_SESSION;
  const log = (line: string): void => options.log(line);
  const host = options.host ?? { pidDomain: hostPidDomain(), bootId: hostBootId() };
  const runtime = createRuntimeFolders({
    epoch: generations.epoch,
    roots: runtimeRootsOf(options.env),
    session,
    facts: options.facts ?? hostProcesses,
    host,
    self: options.self,
    log,
  });
  const open = new Set<string>();
  const witnesses = new Map<string, LaunchWitness>();
  return {
    start: (env: Readonly<Record<string, string | undefined>> = options.env): LaunchWitness | undefined => {
      const generation = generations.next();
      let ownerJson: string | undefined;
      if (runtime.holder !== undefined) {
        ownerJson = ownerTextOf({
          generation,
          origin: host,
          holder: runtime.holder,
          session,
          isReleased: false,
        });
      }
      const made = createLaunchWitness({
        env,
        isScheduleDenied: options.isScheduleDenied,
        generation,
        ownerJson,
        log,
      });
      if (made === undefined) {
        return undefined;
      }
      open.add(made.dir);
      const witness = recordingWitness(made, { runtime, open, log });
      witnesses.set(made.dir, witness);
      return {
        ...witness,
        close: (): void => {
          witnesses.delete(made.dir);
          witness.close();
        },
      };
    },
    closeAll: (): void => {
      for (const witness of [...witnesses.values()]) {
        witness.close();
      }
      witnesses.clear();
      runtime.release();
    },
    takeOver: (asked: AskedSession): { readonly swept: Promise<void> } => runtime.takeOver(asked),
    carried: runtime.carried,
  };
}

export type { ConnectionWitnesses };
export { createConnectionWitnesses };
