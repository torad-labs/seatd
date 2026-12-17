import type { PathLease } from "@seatd/host/path-lease.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { hostBootId, hostFolderLease, hostPidDomain, hostProcesses } from "../composition/platform.ts";
import type { SweepBounds } from "./acp-carried-folders.adapter.ts";
import { createRuntimeFolders, type RuntimeFolders } from "./acp-carried-launches.adapter.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderOrigin, FolderSession } from "./acp-carried-records.policy.ts";
import type { UnwitnessedRows } from "./acp-carried-unkept.adapter.ts";
import {
  type Generations,
  type LaunchWitness,
  logNoWitness,
  makeLaunchWitness,
  newWitnessName,
  processGenerations,
  runtimeRootsOf,
} from "./acp-launch-witness.adapter.ts";
import type { CarriedLaunches } from "./acp-session-deps.types.ts";
import type { WitnessedRow } from "./acp-task-lifecycle.types.ts";

/*
 * The launch witnesses of a `seatd-pipe --acp` process, one for each `agy` connection it starts. A connection that
 * is replaced (its `agy` died, or the conversation was resumed under the same id) must not leave its records where
 * the next connection's shims read them, and a shim of the old `agy`, started late, must find nothing of the new
 * one's. So each connection has a folder, shims and hook of its own (`makeLaunchWitness`), and no connection ever
 * reads another's.
 *
 * A command can outlive the connection it was started on: its `agy` died, the conversation was cleared, the launcher
 * was closed. Closing a connection therefore removes what only a running connection needs (the hook and the shims)
 * and keeps the folder's records while Desktop is still shown a row for one of its commands, so that the row can be
 * told what became of the command and can stop it (`acp-carried-launches.adapter.ts`). A folder that records no row
 * is removed whole, as before. A translator that starts for the same session takes over what an earlier one left
 * (`takeOver`).
 *
 * Every folder is made where this translator's own environment says, under a root of this user's own
 * (`witnessRootsOf`), and never where the environment its `agy` is started with says: SessionStart's hooks may have
 * changed the runtime folders, and a folder made where they point would not be where the next translator looks. What
 * a witness takes from its `agy`'s environment is `PATH` alone: its shims stand in front of the shells that
 * environment finds, so the same `PATH` that finds a shell for `agy` finds the one the shim runs, and a shell that
 * environment lacks has no shim.
 *
 * The translator holds the lease of each folder from before it is made (`acp-carried-folders.adapter.ts`). A folder
 * whose lease could not be had is made all the same and removed whole with its connection. A row that is not
 * recorded, in such a folder or because its record could not be written, does not go unsaid with its connection: it
 * is shown from then on as of a state not known, and nothing is done through it (`acp-carried-unkept.adapter.ts`).
 * So is every row of a connection that has no witness at all, because no folder could be made for it or because
 * launches are not witnessed (`--acp-launch-witness=off`): its rows are held under no folder (`unwitnessed`).
 */

interface ConnectionWitnesses {
  /**
   * A witness for one connection about to start with `env`, the environment its `agy` is given (the translator's own
   * when none is said); none when no folder could be made. The connection ends it.
   */
  start(env?: Readonly<Record<string, string | undefined>>): LaunchWitness | undefined;
  /**
   * The rows of the connection `generation`, which was given no witness: each is held while the connection is open,
   * and one still shown when it closes stays listed, as a row whose launch was never recorded.
   */
  unwitnessed(generation: string): UnwitnessedRows;
  /** Ends every witness still open and lets go of every folder kept, synchronously, for a process that is exiting. */
  closeAll(): void;
  /**
   * Takes over what an earlier translator of `asked`'s session left, once, at start, a bounded batch of folders at a
   * time: `taken` settles when every folder was looked at, and the carried rows wait on it (`CarriedLaunches.settled`).
   * What was left of other sessions that nobody can use is swept after; `swept` settles when that is done. Neither
   * fails.
   */
  takeOver(asked: AskedSession): { readonly taken: Promise<void>; readonly swept: Promise<void> };
  /** The commands that outlived their connection, in the folders this process holds. */
  readonly carried: CarriedLaunches;
}

interface ConnectionWitnessesOptions {
  /** The translator's own environment: where its folders are made, and what a connection with no other is given. */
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
  /** What a folder is held by; the platform's own lease unless given. */
  readonly lease?: PathLease | undefined;
  /** What one start's sweep is bounded by; the build's own bounds unless given. */
  readonly sweep?: SweepBounds | undefined;
  /** Launches are not witnessed: no folder is made, looked for or taken over, and every connection has no witness. */
  readonly isOff?: boolean | undefined;
  log(line: string): void;
}

const NO_SESSION: FolderSession = { id: undefined, launcher: undefined };

/** The witness of one connection with its rows recorded in its folder, and its folder retired when it closes. */
function recordingWitness(
  made: LaunchWitness,
  how: { readonly runtime: RuntimeFolders; readonly open: Set<string> },
): LaunchWitness {
  const { runtime, open } = how;
  const { dir, generation } = made;
  return {
    ...made,
    // A row is noted only for a connection still open: what a closed one showed is its folder's, or lost.
    noteRow: (row: WitnessedRow): void => {
      if (open.has(dir)) {
        runtime.noteRow(dir, { ...row, generation });
      }
    },
    noteRowEnded: (rowId: string): void => {
      if (open.has(dir)) {
        runtime.noteRowEnded(dir, rowId);
      }
    },
    refuseLaunch: (token: string): void => {
      if (open.has(dir)) {
        runtime.refuseLaunch(dir, token);
      }
    },
    close: (): void => {
      if (open.delete(dir)) {
        runtime.retire(dir);
      }
    },
  };
}

/**
 * A witness for the connection `generation` in the first root that takes its folder, with the folder's lease taken
 * before the folder is made; none, said once, when no root takes it.
 */
function witnessIn(
  runtime: RuntimeFolders,
  options: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly isScheduleDenied: boolean;
    readonly generation: string;
    /** The pid space and the boot this translator reads: what a folder's owner record says, and its witness. */
    readonly origin: FolderOrigin;
    log(line: string): void;
  },
): LaunchWitness | undefined {
  let failure = "no runtime folder";
  for (const place of runtime.roots) {
    const name = newWitnessName();
    const dir = `${place.root}/${name}`;
    let ownerJson: string | undefined;
    if (place.isCarried) {
      ownerJson = runtime.begin(dir, options.generation);
    }
    const made = makeLaunchWitness({ root: place.root, name }, { ...options, ownerJson });
    if ("witness" in made) {
      return made.witness;
    }
    // Nothing was made at the folder's name, and its lease names nothing.
    runtime.retire(dir);
    ({ failure } = made);
  }
  logNoWitness(options, failure);
  return undefined;
}

function createConnectionWitnesses(options: ConnectionWitnessesOptions): ConnectionWitnesses {
  const generations = options.generations ?? processGenerations;
  const log = (line: string): void => options.log(line);
  let lease = hostFolderLease();
  if ("lease" in options) {
    ({ lease } = options);
  }
  // Read once: what a folder's owner record says of where its launches were recorded is what its witness says.
  const host: FolderOrigin = options.host ?? { pidDomain: hostPidDomain(), bootId: hostBootId() };
  let bases: readonly string[] = [];
  if (options.isOff !== true) {
    bases = runtimeRootsOf(options.env);
  }
  const runtime = createRuntimeFolders({
    bases,
    session: options.session ?? NO_SESSION,
    facts: options.facts ?? hostProcesses,
    host,
    lease,
    sweep: options.sweep,
    log,
  });
  const open = new Set<string>();
  const witnesses = new Map<string, LaunchWitness>();
  return {
    unwitnessed: (generation: string): UnwitnessedRows => runtime.unwitnessed(generation),
    start: (env: Readonly<Record<string, string | undefined>> = options.env): LaunchWitness | undefined => {
      if (options.isOff === true) {
        return undefined;
      }
      const made = witnessIn(runtime, {
        env,
        isScheduleDenied: options.isScheduleDenied,
        generation: generations.next(),
        origin: host,
        log,
      });
      if (made === undefined) {
        return undefined;
      }
      open.add(made.dir);
      const witness = recordingWitness(made, { runtime, open });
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
    takeOver: (asked: AskedSession): { readonly taken: Promise<void>; readonly swept: Promise<void> } =>
      runtime.takeOver(asked),
    carried: runtime.carried,
  };
}

export type { ConnectionWitnesses };
export { createConnectionWitnesses };
