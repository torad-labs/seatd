import { readLaunchArrivalsSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { hostStartForm } from "../composition/platform.ts";
import { claimedTokenIn } from "./acp-carried-claims.adapter.ts";
import { factsOf, type KeptFolder, type Runtime } from "./acp-carried-folders.adapter.ts";
import { type CarriedClass, carriedClassOf, originScopeOf } from "./acp-carried-launches.policy.ts";
import type { CarriedRowRecord, FolderOrigin } from "./acp-carried-records.policy.ts";
import { type GroupReads, groupStateFrom, groupStateOf } from "./acp-command-group.adapter.ts";
import { type WitnessedGroup, witnessedGroupOf } from "./acp-command-stop.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { type LaunchIdentity, launchIdentityOf } from "./acp-launch-identity.policy.ts";

/*
 * What the host says now of a command a runtime folder records (`acp-carried-launches.policy.ts`): its launch record
 * read from the folder, and the recorded shell and its group asked of the host, each time it is asked. Nothing here
 * signals a process to find anything out. Which launch a row is of is `acp-carried-claims.adapter.ts`.
 */

/** The launch a token names, as the folder's witness recorded it: none for no token, and no one launch for a token in dispute. */
function launchUnder(dir: string, token: string | "ambiguous" | undefined): LaunchIdentity | undefined {
  if (token === undefined) {
    return undefined;
  }
  if (token === "ambiguous") {
    return { kind: "ambiguous" };
  }
  return launchIdentityOf(readLaunchArrivalsSync(dir, token) ?? "");
}

/**
 * The launch a row of a folder nobody holds lays claim to, for a sweep: every launch the folder records is asked
 * about there, so whose a launch is among its rows decides nothing, and nothing is written. A row that lays claim to
 * no one launch says so, which keeps its folder.
 */
function sweptLaunchIn(dir: string, row: CarriedRowRecord): LaunchIdentity | undefined {
  if (row.launch === "conflict") {
    return { kind: "ambiguous" };
  }
  return launchUnder(dir, claimedTokenIn(dir, row));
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

/** What the host says now of the launch `token` names, in the folder it was recorded in. */
function classUnder(
  runtime: Runtime,
  folder: Pick<KeptFolder, "dir" | "origin">,
  token: string | "ambiguous" | undefined,
): Promise<CarriedClass> {
  let launch: LaunchIdentity | undefined;
  try {
    launch = launchUnder(folder.dir, token);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a carried launch could not be read (${describeError(error)})`);
  }
  return classOf(runtime, folder.origin, { launch });
}

export { classOf, classUnder, sweptLaunchIn };
