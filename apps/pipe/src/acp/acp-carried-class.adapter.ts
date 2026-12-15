import { writeRowSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import {
  readLaunchArrivalsSync,
  readLaunchTokenSync,
} from "../adapters/host-files/launch-witness-files.adapter.ts";
import { hostStartForm } from "../composition/platform.ts";
import {
  factsOf,
  type KeptFolder,
  type RowsRead,
  type Runtime,
  rowsIn,
} from "./acp-carried-folders.adapter.ts";
import { type CarriedClass, carriedClassOf, originScopeOf } from "./acp-carried-launches.policy.ts";
import { type CarriedRowRecord, type FolderOrigin, rowTextOf } from "./acp-carried-records.policy.ts";
import { type GroupReads, groupStateFrom, groupStateOf } from "./acp-command-group.adapter.ts";
import { type WitnessedGroup, witnessedGroupOf } from "./acp-command-stop.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { type LaunchIdentity, launchIdentityOf } from "./acp-launch-identity.policy.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";

/*
 * What the host says now of a command a runtime folder records (`acp-carried-launches.policy.ts`): its launch record
 * read from the folder, and the recorded shell and its group asked of the host, each time it is asked. Nothing here
 * signals a process to find anything out.
 */

/** A folder's rows, read whole or not, among which one row's launch is told from another's. */
interface RowsOfFolder extends RowsRead {
  readonly dir: string;
  log?(line: string): void;
}

/** The token of the one launch the folder's witness recorded under a name `agy` gave. */
function namedTokenIn(dir: string, given: string): string | "ambiguous" | undefined {
  const name = launchNameOfTask(given);
  if (name === undefined) {
    return undefined;
  }
  return readLaunchTokenSync(dir, name);
}

/** The token a row lays claim to: the one it was bound to, or the one recorded under its name while it is pending. */
function claimedTokenIn(dir: string, row: CarriedRowRecord): string | undefined {
  if (row.launch === "conflict" || row.launch === "unnamed") {
    return undefined;
  }
  const token = row.launch ?? namedTokenIn(dir, row.launchName);
  if (token === "ambiguous") {
    return undefined;
  }
  return token;
}

/**
 * Records, for good, that none of `rows` is of a launch that can be told: each claimed a launch another invocation's
 * row claims too. It is written so that the refusal holds whichever of the rows is still recorded later: a row is
 * never taken to be a launch's because the row that disputed it is gone.
 */
function refuseRows(folder: RowsOfFolder, rows: readonly CarriedRowRecord[]): void {
  for (const row of rows) {
    try {
      writeRowSync(folder.dir, row.rowId, rowTextOf({ ...row, launch: "conflict" }));
    } catch (error: unknown) {
      folder.log?.(`seatd-pipe: a carried row's refusal could not be recorded (${describeError(error)})`);
    }
  }
}

/**
 * The launch a row is of, by its token. A row whose invocation was bound to a launch on its own connection names
 * that launch, and nothing is looked up. A row recorded as bound to none, under a name that is its invocation's alone,
 * is of the one launch recorded under that name; a row recorded as having no such name is of no launch that can be
 * told, whatever else the folder records. Rows under one name are one invocation's. When a row of another name lays
 * claim to the same launch, the launch is nobody's and every row that claims it is recorded as refused; with a row of
 * the folder unread, which of them the launch is cannot be told just now.
 */
function launchTokenIn(folder: RowsOfFolder, row: CarriedRowRecord): string | "ambiguous" | undefined {
  if (row.launch === "conflict") {
    return "ambiguous";
  }
  if (row.launch === "unnamed") {
    return undefined;
  }
  if (row.launch !== undefined) {
    return row.launch;
  }
  const token = namedTokenIn(folder.dir, row.launchName);
  if (token === undefined || token === "ambiguous") {
    return token;
  }
  if (!folder.isComplete) {
    return "ambiguous";
  }
  const claimants = folder.rows.filter((other) => claimedTokenIn(folder.dir, other) === token);
  if (claimants.some((other) => other.launchName !== row.launchName)) {
    refuseRows(folder, [row, ...claimants.filter((other) => other.rowId !== row.rowId)]);
    return "ambiguous";
  }
  return token;
}

/** The launch a row is of, as the folder's witness recorded it. */
function launchIn(folder: RowsOfFolder, row: CarriedRowRecord): LaunchIdentity | undefined {
  const token = launchTokenIn(folder, row);
  if (token === undefined) {
    return undefined;
  }
  if (token === "ambiguous") {
    return { kind: "ambiguous" };
  }
  return launchIdentityOf(readLaunchArrivalsSync(folder.dir, token) ?? "");
}

/** What the host says now of a recorded launch, in a folder whose launches were recorded at `origin`. */
async function classOf(
  runtime: Runtime,
  origin: FolderOrigin,
  asked: { readonly launch: LaunchIdentity | undefined; readonly reads?: GroupReads | undefined },
): Promise<CarriedClass> {
  const { launch, reads } = asked;
  const scope = originScopeOf(origin, runtime.options.host);
  let group: WitnessedGroup | undefined;
  let isGroupEmpty: boolean | undefined;
  const facts = factsOf(runtime.options);
  if (scope === "same" && launch?.kind === "one" && facts !== undefined) {
    group = witnessedGroupOf(launch, {
      fact: facts.fact(launch.pid),
      ownForm: runtime.options.ownForm ?? hostStartForm(),
      scope,
    });
    if (group.kind === "leaderless" && reads !== undefined) {
      isGroupEmpty = (await groupStateFrom(group.pgid, reads)) === "gone";
    } else if (group.kind === "leaderless") {
      // The recorded shell does not lead the group. What is left of it is known by its number, the shell's own pid.
      isGroupEmpty = (await groupStateOf(group.pgid)) === "gone";
    }
  }
  return carriedClassOf({ scope, launch, group, isGroupEmpty });
}

function rowsOfFolder(runtime: Runtime, folder: Pick<KeptFolder, "dir" | "generation">): RowsOfFolder {
  return {
    dir: folder.dir,
    ...rowsIn(folder.dir, folder.generation),
    log: (line: string): void => runtime.options.log(line),
  };
}

/** What the host says now of the command a row records, in the folder it was recorded in. */
function classIn(
  runtime: Runtime,
  folder: Pick<KeptFolder, "dir" | "origin" | "generation">,
  row: CarriedRowRecord,
): Promise<CarriedClass> {
  let launch: LaunchIdentity | undefined;
  try {
    launch = launchIn(rowsOfFolder(runtime, folder), row);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a carried launch could not be read (${describeError(error)})`);
  }
  return classOf(runtime, folder.origin, { launch });
}

/** The launch a row a translator holds is of, by its token; nothing when its folder could not be read. */
function heldLaunchTokenIn(
  runtime: Runtime,
  folder: Pick<KeptFolder, "dir" | "generation">,
  row: CarriedRowRecord,
): string | "ambiguous" | undefined {
  try {
    return launchTokenIn(rowsOfFolder(runtime, folder), row);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a carried launch could not be read (${describeError(error)})`);
    return undefined;
  }
}

export { classIn, classOf, heldLaunchTokenIn, launchIn };
