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
import type { CarriedRowRecord, FolderOrigin } from "./acp-carried-records.policy.ts";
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
}

/** The token of the one launch the folder's witness recorded under a name `agy` gave. */
function namedTokenIn(dir: string, given: string): string | "ambiguous" | undefined {
  const name = launchNameOfTask(given);
  if (name === undefined) {
    return undefined;
  }
  return readLaunchTokenSync(dir, name);
}

/**
 * The launch a row is of, by its token. A row whose invocation was bound to a launch on its own connection names
 * that launch, and nothing is looked up. A row recorded before any launch was bound is of the one launch recorded
 * under the name `agy` gave its invocation, and only while no other row of the folder is of that launch: with
 * another, or with a row of the folder unread, which of them the launch is cannot be told, and it is nobody's.
 */
function launchTokenIn(folder: RowsOfFolder, row: CarriedRowRecord): string | "ambiguous" | undefined {
  if (row.launch === "conflict") {
    return "ambiguous";
  }
  if (row.launch !== undefined) {
    return row.launch;
  }
  const token = namedTokenIn(folder.dir, row.launchName);
  if (token === undefined || token === "ambiguous") {
    return token;
  }
  const isAnothers = folder.rows.some(
    (other) =>
      other.rowId !== row.rowId &&
      (other.launch === token ||
        (other.launch === undefined && namedTokenIn(folder.dir, other.launchName) === token)),
  );
  if (isAnothers || !folder.isComplete) {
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

/** What the host says now of the command a row records, in the folder it was recorded in. */
function classIn(
  runtime: Runtime,
  folder: Pick<KeptFolder, "dir" | "origin" | "generation">,
  row: CarriedRowRecord,
): Promise<CarriedClass> {
  let launch: LaunchIdentity | undefined;
  try {
    launch = launchIn({ dir: folder.dir, ...rowsIn(folder.dir, folder.generation) }, row);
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
    return launchTokenIn({ dir: folder.dir, ...rowsIn(folder.dir, folder.generation) }, row);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a carried launch could not be read (${describeError(error)})`);
    return undefined;
  }
}

export { classIn, classOf, heldLaunchTokenIn, launchIn };
