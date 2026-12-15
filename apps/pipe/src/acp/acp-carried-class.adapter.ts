import { readLaunchRecordSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { hostStartForm } from "../composition/platform.ts";
import { factsOf, type KeptFolder, type Runtime } from "./acp-carried-folders.adapter.ts";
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

/** The launch a row's name was announced with, as the folder's witness recorded it. */
function launchIn(dir: string, row: CarriedRowRecord): LaunchIdentity | undefined {
  const name = launchNameOfTask(row.launchName);
  if (name === undefined) {
    return undefined;
  }
  const record = readLaunchRecordSync(dir, name);
  if (record === undefined) {
    return undefined;
  }
  if (record === "ambiguous") {
    return { kind: "ambiguous" };
  }
  return launchIdentityOf(record.arrivals);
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
  folder: Pick<KeptFolder, "dir" | "origin">,
  row: CarriedRowRecord,
): Promise<CarriedClass> {
  let launch: LaunchIdentity | undefined;
  try {
    launch = launchIn(folder.dir, row);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a carried launch could not be read (${describeError(error)})`);
  }
  return classOf(runtime, folder.origin, { launch });
}

export { classIn, classOf, launchIn };
