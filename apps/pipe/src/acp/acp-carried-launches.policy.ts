import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import { isHostSession } from "@seatd/protocol/host-session";
import type { FolderHolder, FolderOrigin, FolderOwner, FolderSession } from "./acp-carried-records.policy.ts";
import type { WitnessedGroup } from "./acp-command-stop.policy.ts";
import type { LaunchIdentity } from "./acp-launch-identity.policy.ts";

/*
 * A command that outlives the `agy` connection it was started on (`acp-connection-witnesses.adapter.ts`). Its launch
 * witness's folder is kept, with a record of who holds the folder and one for each row Desktop still shows
 * (`acp-carried-records.policy.ts`), so that the next connection, or the next translator of the same session, can say
 * what became of the command and stop it. Nothing here does I/O: this is what may be concluded from those records.
 *
 * A folder is held by one translator at a time (`FolderHolder`). Another translator takes it only when its holder
 * let it go or is verified dead, and only for the same session: the one it resumes, or the one Desktop names both.
 * What a row's command is doing is read from the operating system each time it is asked (`carriedClassOf`), never
 * from what was true when the record was written.
 */

/** What Desktop is shown of a command restored in a translator that never knew its description. */
const CARRIED_LABEL = "Command started on an earlier connection";
/** The one end of a carried command verified to have exited: nobody is left to say how. */
const GONE_SUMMARY = "No longer running; its outcome was not reported.";

/** The translator asking, as far as a folder's holder is compared with it. */
interface Asker {
  readonly epoch: string;
  readonly pidDomain: string | undefined;
  readonly bootId: string | undefined;
}

/**
 * Where a folder's holder stands: `mine` is this translator; `dead` is a life of a pid that is verified over (no such
 * process, another life of the pid, or another boot of the machine); `alive` is that very life still running;
 * `unknown` is anything the host would not say, and a holder in a pid space this translator cannot read.
 */
type HolderState = "mine" | "dead" | "alive" | "unknown";

function holderStateOf(
  holder: FolderHolder,
  asker: Asker,
  identityOf: (pid: number) => Read<ProcessIdentity> | undefined,
): HolderState {
  if (holder.epoch === asker.epoch) {
    return "mine";
  }
  if (holder.pidDomain === undefined || holder.pidDomain !== asker.pidDomain) {
    return "unknown";
  }
  if (holder.bootId !== undefined && asker.bootId !== undefined && holder.bootId !== asker.bootId) {
    return "dead";
  }
  const read = identityOf(holder.pid);
  if (read === undefined || read.kind === "unreadable") {
    return "unknown";
  }
  if (read.kind === "absent" || read.value.start !== holder.start) {
    return "dead";
  }
  return "alive";
}

/** The session a starting translator runs, by the ids it was given. */
interface AskedSession {
  /** The session it resumes (`--resume`); none when it begins one. */
  readonly resumeId: string | undefined;
  readonly hostSessionId: string | undefined;
}

/** Whether the folder is of the session the translator was started for: the one it resumes, or Desktop's own. */
function isSameSession(session: FolderSession, asked: AskedSession): boolean {
  if (asked.resumeId !== undefined && session.id === asked.resumeId) {
    return true;
  }
  return asked.hostSessionId !== undefined && session.hostSessionId === asked.hostSessionId;
}

/**
 * Whether a starting translator may take a folder over. Its holder must have let it go or be verified dead, in a pid
 * space this translator reads; and the folder must be of the same session. Anything less leaves the folder alone.
 */
function mayAdopt(
  owner: FolderOwner,
  holder: HolderState,
  asked: AskedSession & Pick<Asker, "pidDomain">,
): boolean {
  if (owner.holder.pidDomain === undefined || owner.holder.pidDomain !== asked.pidDomain) {
    return false;
  }
  // A holder that closed in order said so itself: that needs no read of its process.
  const isFreed = holder === "dead" || (owner.isReleased && holder !== "mine");
  return isFreed && isSameSession(owner.session, asked);
}

/** Why a carried command's state is not known. */
type UnresolvedReason = "olderBuild" | "unidentified" | "ambiguous" | "unverified";

/** The stop outcomes that signal nothing (`CommandStop`, `acp-session-deps.types.ts`). */
type CarriedRefusal = "none" | "unversioned" | "unidentified" | "ambiguous" | "unverified";

const REFUSALS: Readonly<Record<UnresolvedReason, CarriedRefusal>> = {
  olderBuild: "unversioned",
  unidentified: "unidentified",
  ambiguous: "ambiguous",
  unverified: "unverified",
};

/**
 * What became of a carried command: `restored` is its witnessed shell still leading its group, the very life the
 * record names; `gone` is that life verified over with no process left of its group; `unresolved` is everything
 * else, which is shown as unknown and never signalled.
 */
type CarriedClass =
  | { readonly kind: "restored" }
  | { readonly kind: "gone" }
  | { readonly kind: "unresolved"; readonly reason: UnresolvedReason };

/**
 * How the host a translator runs on stands to the one a folder's launches were recorded on: `same` is the same pid
 * space on the same boot, both positively known; `rebooted` is the same pid space on another boot, which no process
 * of the folder's outlived; `unknown` is everything else, two unknowns that happen to be equal included.
 */
type OriginScope = "same" | "rebooted" | "unknown";

function originScopeOf(origin: FolderOrigin, host: FolderOrigin): OriginScope {
  if (
    origin.pidDomain === undefined ||
    origin.bootId === undefined ||
    host.pidDomain === undefined ||
    host.bootId === undefined ||
    origin.pidDomain !== host.pidDomain
  ) {
    return "unknown";
  }
  if (origin.bootId !== host.bootId) {
    return "rebooted";
  }
  return "same";
}

/** What was read of a carried command: its launch record, and what the host says of the recorded process. */
interface CarriedRead {
  /** Whether the recorded pid and start can be compared with this host's processes at all. */
  readonly scope: OriginScope;
  /** The launch the folder's witness recorded under the row's name; `ambiguous` or nothing as the record reads. */
  readonly launch: LaunchIdentity | undefined;
  /** The recorded shell's group as the host answers for it; none when the record names no one process. */
  readonly group: WitnessedGroup | undefined;
  /**
   * For a group the recorded shell does not lead: whether the process table itself says no process of it is left;
   * none when that was not read, or could not be.
   */
  readonly isGroupEmpty: boolean | undefined;
}

function unresolved(reason: UnresolvedReason): CarriedClass {
  return { kind: "unresolved", reason };
}

/**
 * `gone` is said only on positive evidence: the machine has rebooted since, or the recorded shell does not lead its
 * group and the process table says no process of that group is left. A recorded shell that is merely not the one
 * running under its pid now proves nothing of what it left behind.
 */
function carriedClassOf(read: CarriedRead): CarriedClass {
  const { launch, group } = read;
  if (read.scope === "rebooted") {
    return { kind: "gone" };
  }
  if (read.scope === "unknown") {
    return unresolved("unverified");
  }
  if (launch === undefined || launch.kind === "unidentified") {
    return unresolved("unidentified");
  }
  if (launch.kind === "unversioned") {
    return unresolved("olderBuild");
  }
  if (launch.kind === "ambiguous") {
    return unresolved("ambiguous");
  }
  if (group === undefined || group.kind === "unverified") {
    return unresolved("unverified");
  }
  if (group.kind === "live") {
    return { kind: "restored" };
  }
  if (read.isGroupEmpty === true) {
    return { kind: "gone" };
  }
  return unresolved("unverified");
}

/** What a Stop of a carried command that is not running as recorded answers, with no signal. */
function refusalOf(found: Exclude<CarriedClass, { kind: "restored" }>): CarriedRefusal {
  if (found.kind === "gone") {
    return "none";
  }
  return REFUSALS[found.reason];
}

/** What a row says, once, of a command whose state is not known. */
const UNRESOLVED_WORDS: Readonly<Record<UnresolvedReason, string>> = {
  olderBuild: "State unknown: its record is from an older build, so it could not be verified.",
  unidentified: "State unknown: its launch was not recorded, so it could not be verified.",
  ambiguous: "State unknown: more than one launch claims it, so it could not be verified.",
  unverified: "State unknown: it could not be verified whether this command still runs.",
};

function unresolvedWordsOf(reason: UnresolvedReason): string {
  return UNRESOLVED_WORDS[reason];
}

/**
 * Whether a folder nobody will take over may be removed: its holder is verified dead or let it go, and every row it
 * still records is of a command verified gone. Anything not verified keeps the folder.
 */
function maySweep(owner: FolderOwner, holder: HolderState, rows: readonly CarriedClass[]): boolean {
  return isLetGo(owner, holder) && rows.every((row) => row.kind === "gone");
}

/** Whether nobody holds the folder: its holder is verified dead, or closed in order and is not unknown to this host. */
function isLetGo(owner: FolderOwner, holder: HolderState): boolean {
  return holder === "dead" || (owner.isReleased && holder !== "mine" && holder !== "unknown");
}

/** The flag Desktop qualifies a resume with to begin another session from the one it names. */
const FORK_FLAG = "--fork-session";

/** The ids a translator was started with: the session it runs, the one it may take over from, and Desktop's own. */
interface SessionIds {
  readonly runs: string | undefined;
  readonly resumes: string | undefined;
  readonly hostSessionId: string | undefined;
}

function sessionIdsOf(launch: {
  readonly resume: string | undefined;
  readonly sessionId: string | undefined;
  /** The arguments Desktop gave `claude`, read for the fork flag alone. */
  readonly argv: readonly string[];
  /** Desktop's id for the session as the environment has it; anything that is not one of Desktop's ids is none. */
  readonly hostSessionId: string | undefined;
}): SessionIds {
  let hostSessionId: string | undefined;
  if (launch.hostSessionId !== undefined && isHostSession(launch.hostSessionId)) {
    ({ hostSessionId } = launch);
  }
  if (launch.argv.includes(FORK_FLAG)) {
    // A fork begins another session from the one it names: that session's commands stay that session's.
    return { runs: launch.sessionId, resumes: undefined, hostSessionId };
  }
  return { runs: launch.resume ?? launch.sessionId, resumes: launch.resume, hostSessionId };
}

export type { AskedSession, CarriedClass, OriginScope };
export {
  CARRIED_LABEL,
  carriedClassOf,
  GONE_SUMMARY,
  holderStateOf,
  isLetGo,
  mayAdopt,
  maySweep,
  originScopeOf,
  refusalOf,
  sessionIdsOf,
  unresolvedWordsOf,
};
