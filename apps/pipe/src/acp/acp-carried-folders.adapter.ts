import type { ProcessFacts, ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import {
  listLaunchWitnessDirsSync,
  readOwnerSync,
  readRowsSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import { readLaunchRecordSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { hostStartForm } from "../composition/platform.ts";
import { type CarriedClass, carriedClassOf, originScopeOf } from "./acp-carried-launches.policy.ts";
import {
  type CarriedRowRecord,
  type FolderHolder,
  type FolderOrigin,
  type FolderOwner,
  type FolderSession,
  ownerOf,
  rowOf,
} from "./acp-carried-records.policy.ts";
import { groupStateOf } from "./acp-command-group.adapter.ts";
import { type WitnessLaunches, witnessLaunchesOf } from "./acp-command-stop.adapter.ts";
import { type WitnessedGroup, witnessedGroupOf } from "./acp-command-stop.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { type ArrivalForm, type LaunchIdentity, launchIdentityOf } from "./acp-launch-identity.policy.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";
import type { ActiveTaskSummary } from "./acp-task.types.ts";

/*
 * The runtime folders one translator holds beyond the connections that made them (`acp-carried-launches.policy.ts`),
 * as they are read: who a folder's owner record names, the rows it records, and what the host says now of the command
 * a row records. Nothing here signals a process to find anything out.
 */

/** The most folders listed under one runtime folder: what bounds every search of them. */
const FOLDERS_LISTED = 1024;

interface RuntimeFoldersOptions {
  /** This translator's own random name (`Generations.epoch`). */
  readonly epoch: string;
  /** The roots folders are made under, in the order a witness tries them. */
  readonly roots: readonly string[];
  /** The session this translator runs, written on the folders it takes over. */
  readonly session: FolderSession;
  /** The host's process reads; none on a platform seatd does not run on, where nothing is verified or kept. */
  facts(): ProcessFacts | undefined;
  readonly host: { readonly pidDomain: string | undefined; readonly bootId: string | undefined };
  /** The form this host writes its own starts in; the platform's unless given. */
  readonly ownForm?: ArrivalForm | undefined;
  /** The translator's own process, as its holder record names it; read from the host unless given. */
  readonly self?: { readonly pid: number; readonly start: string } | undefined;
  log(line: string): void;
}

/** A folder this translator holds that no live connection uses. */
interface KeptFolder {
  readonly dir: string;
  readonly generation: string;
  /** Where the folder's launches were recorded, as its owner record has said since it was made. */
  readonly origin: FolderOrigin;
  readonly launches: WitnessLaunches;
}

/** A folder's owner record as it was read, with its text: what a later read is compared with. */
interface OwnerRead {
  readonly owner: FolderOwner;
  readonly text: string;
}

interface Runtime {
  readonly options: RuntimeFoldersOptions;
  readonly holder: FolderHolder | undefined;
  readonly kept: Map<string, KeptFolder>;
  readonly descriptions: Map<string, string>;
  /** The carried rows Desktop is shown now, by row. */
  readonly listed: Map<string, ActiveTaskSummary>;
}

function factsOf(options: RuntimeFoldersOptions): ProcessFacts | undefined {
  try {
    return options.facts();
  } catch (error: unknown) {
    options.log(`seatd-pipe: the host's process reads could not be made (${describeError(error)})`);
    return undefined;
  }
}

function holderOf(options: RuntimeFoldersOptions): FolderHolder | undefined {
  let { self } = options;
  if (self === undefined) {
    const read = factsOf(options)?.identity(process.pid);
    if (read?.kind === "known") {
      self = { pid: process.pid, start: read.value.start };
    }
  }
  if (self === undefined) {
    return undefined;
  }
  return { epoch: options.epoch, ...self, pidDomain: options.host.pidDomain, bootId: options.host.bootId };
}

/** The folder's owner record, with its text; nothing for a folder with none this build reads, or none readable. */
function ownerIn(runtime: Runtime, dir: string): OwnerRead | undefined {
  try {
    const text = readOwnerSync(dir);
    const owner = ownerOf(text);
    if (text === undefined || owner === undefined) {
      return undefined;
    }
    return { owner, text };
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a runtime folder's owner could not be read (${describeError(error)})`);
    return undefined;
  }
}

function rowsIn(runtime: Runtime, dir: string, generation: string): readonly CarriedRowRecord[] {
  try {
    return readRowsSync(dir)
      .map((text) => rowOf(text))
      .filter((row): row is CarriedRowRecord => row?.generation === generation);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a runtime folder's rows could not be read (${describeError(error)})`);
    return [];
  }
}

function keep(runtime: Runtime, dir: string, owner: FolderOwner): void {
  const { options } = runtime;
  runtime.kept.set(dir, {
    dir,
    generation: owner.generation,
    origin: owner.origin,
    launches: witnessLaunchesOf({
      witnessDir: dir,
      facts: (): ProcessFacts | undefined => options.facts(),
      ownForm: options.ownForm,
      log: (line: string): void => options.log(line),
    }),
  });
}

function drop(runtime: Runtime, dir: string): void {
  runtime.kept.get(dir)?.launches.close();
  runtime.kept.delete(dir);
}

function isMine(runtime: Runtime, owner: FolderOwner): boolean {
  return owner.holder.epoch === runtime.options.epoch;
}

function identityReadOf(runtime: Runtime): (pid: number) => Read<ProcessIdentity> | undefined {
  return (pid: number) => factsOf(runtime.options)?.identity(pid);
}

function askerOf(runtime: Runtime): {
  epoch: string;
  pidDomain: string | undefined;
  bootId: string | undefined;
} {
  const { options } = runtime;
  return { epoch: options.epoch, pidDomain: options.host.pidDomain, bootId: options.host.bootId };
}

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

/** What the host says now of the command a row records, in the folder it was recorded in. */
async function classIn(
  runtime: Runtime,
  folder: Pick<KeptFolder, "dir" | "origin">,
  row: CarriedRowRecord,
): Promise<CarriedClass> {
  const scope = originScopeOf(folder.origin, runtime.options.host);
  let launch: LaunchIdentity | undefined;
  try {
    launch = launchIn(folder.dir, row);
  } catch (error: unknown) {
    runtime.options.log(`seatd-pipe: a carried launch could not be read (${describeError(error)})`);
  }
  let group: WitnessedGroup | undefined;
  let isGroupEmpty: boolean | undefined;
  const facts = factsOf(runtime.options);
  if (scope === "same" && launch?.kind === "one" && facts !== undefined) {
    group = witnessedGroupOf(launch, {
      fact: facts.fact(launch.pid),
      ownForm: runtime.options.ownForm ?? hostStartForm(),
    });
    if (group.kind === "leaderless") {
      // The recorded shell does not lead the group. What is left of it is known by its number, the shell's own pid.
      isGroupEmpty = (await groupStateOf(group.pgid)) === "gone";
    }
  }
  return carriedClassOf({ scope, launch, group, isGroupEmpty });
}

/** The folders under the runtime roots that this translator does not hold; fewer when a root could not be listed. */
function unheldDirsOf(runtime: Runtime): readonly string[] {
  const dirs: string[] = [];
  for (const root of new Set(runtime.options.roots)) {
    try {
      for (const dir of listLaunchWitnessDirsSync(root, FOLDERS_LISTED)) {
        if (!runtime.kept.has(dir)) {
          dirs.push(dir);
        }
      }
    } catch (error: unknown) {
      runtime.options.log(`seatd-pipe: the runtime folders could not be listed (${describeError(error)})`);
    }
  }
  return dirs;
}

export type { KeptFolder, OwnerRead, Runtime, RuntimeFoldersOptions };
export { askerOf, classIn, drop, holderOf, identityReadOf, isMine, keep, ownerIn, rowsIn, unheldDirsOf };
