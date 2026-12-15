import type { FolderOrigin, FolderOwner, FolderSession } from "./acp-carried-records.policy.ts";
import type { WitnessedGroup } from "./acp-command-stop.policy.ts";
import type { LaunchIdentity } from "./acp-launch-identity.policy.ts";
import type { LauncherIdentity, LauncherLife, LauncherSaid } from "./acp-launcher-identity.policy.ts";

/*
 * A command that outlives the `agy` connection it was started on (`acp-connection-witnesses.adapter.ts`). Its launch
 * witness's folder is kept, with a record of what the folder is of and one for each row Desktop still shows
 * (`acp-carried-records.policy.ts`), so that the next connection, or the next translator of the same session, can say
 * what became of the command and stop it. Nothing here does I/O: this is what may be concluded from those records.
 *
 * A folder is held by one translator at a time: the one that has its lease, which the host takes back when that
 * translator ends and at no other time (`acp-carried-folders.adapter.ts`). Another translator takes a folder only
 * with that lease in hand, and only as the folder's session goes on (`mayAdopt`): it resumes that very session, or
 * the launcher that ran it began this one in its place at a clear and says so. Desktop's own id for a session, a
 * variable of the environment, decides nothing: a translator of another session nested in this one inherits it.
 * What a row's command is doing is read from the operating system each time it is asked (`carriedClassOf`), never
 * from what was true when the record was written.
 */

/** What Desktop is shown of a command restored in a translator that never knew its description. */
const CARRIED_LABEL = "Command started on an earlier connection";
/** The last four hex digits of a row's id: enough to tell one restored row from another, and the same each time. */
const ROW_MARK = /(?<mark>[a-f0-9]{4})$/u;
/** What a carried command verified to have exited is said to be: nobody is left to say how it ended. */
const GONE_SUMMARY = "No longer running; its outcome was not reported.";

/**
 * The label of a restored row whose description this translator never knew. It says nothing of the command, which
 * is never written anywhere, and carries a short mark of the row's own id so that two such rows are told apart.
 */
function carriedLabelOf(rowId: string): string {
  const mark = ROW_MARK.exec(rowId)?.groups?.mark;
  if (mark === undefined) {
    return CARRIED_LABEL;
  }
  return `${CARRIED_LABEL} (${mark})`;
}

/** How a starting translator stands to the sessions before it, by what it was started with. */
interface AskedSession {
  /** The session it resumes (`--resume` of that very id, and no fork); none when it begins one. */
  readonly resumeId: string | undefined;
  /** The session its launcher says this one was begun in place of, at a clear; none when the launcher said none. */
  readonly succeeds: string | undefined;
  /** The launcher that started it, read alive at its start; none when it could not be checked. */
  readonly launcher: LauncherIdentity | undefined;
}

function isSameLauncher(one: LauncherIdentity | undefined, other: LauncherIdentity | undefined): boolean {
  return one !== undefined && other !== undefined && one.pid === other.pid && one.start === other.start;
}

/**
 * Whether the folder's session goes on in the translator that asks. A resume goes on with the session it names,
 * whatever launcher runs it now. A clear goes on only by the launcher's own word and under that very launcher: it
 * ran the folder's session, it outlived the clear, and it is the one that started this translator. A translator
 * that both resumes a session and succeeds one was told two things, and goes on with neither.
 */
function isSuccessor(session: FolderSession, asked: AskedSession): boolean {
  if (session.id === undefined || (asked.resumeId !== undefined && asked.succeeds !== undefined)) {
    return false;
  }
  if (asked.resumeId !== undefined) {
    return session.id === asked.resumeId;
  }
  return session.id === asked.succeeds && isSameLauncher(session.launcher, asked.launcher);
}

/**
 * Whether a translator that has a folder's lease may keep the folder as its own. The folder's launches must have been
 * recorded in the pid space this translator reads, and the folder's session must go on in it. Anything less leaves
 * the folder as it was.
 */
function mayAdopt(owner: FolderOwner, asked: AskedSession & Pick<FolderOrigin, "pidDomain">): boolean {
  if (owner.origin.pidDomain === undefined || owner.origin.pidDomain !== asked.pidDomain) {
    return false;
  }
  return isSuccessor(owner.session, asked);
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
 * Whether a folder nobody will take over may be removed: every command it records, for a row or for none, is
 * verified gone. One command not verified keeps the folder, and so does a folder whose records could not all be read,
 * which is decided before this is asked (`acp-carried-takeover.adapter.ts`).
 */
function maySweep(commands: readonly CarriedClass[]): boolean {
  return commands.every((command) => command.kind === "gone");
}

/** The flag Desktop qualifies a resume with to begin another session from the one it names. */
const FORK_FLAG = "--fork-session";

/** What a translator was started with, as far as the sessions before it go. Its environment is no part of it. */
interface StartedWith {
  readonly resume: string | undefined;
  readonly sessionId: string | undefined;
  /** The arguments Desktop gave `claude`, read for the fork flag alone. */
  readonly argv: readonly string[];
  /** What its launcher said to it, on its own arguments. */
  readonly said: Partial<LauncherSaid>;
  /** What the host answered for the launcher's pid; none when no launcher said which process it is. */
  readonly life: LauncherLife | undefined;
}

/** The session a translator runs, as its folders record it, and how it stands to the sessions before it. */
interface Provenance {
  readonly session: FolderSession;
  readonly asked: AskedSession;
}

/**
 * A fork begins another session from the one it names: that session's commands stay that session's, so a fork
 * resumes nothing. A launcher counts only when the host answered for that very life of its pid: one that could not
 * be checked is no launcher, here and in the folders this translator makes.
 */
function provenanceOf(started: StartedWith): Provenance {
  let runs = started.resume ?? started.sessionId;
  let resumes = started.resume;
  if (started.argv.includes(FORK_FLAG)) {
    runs = started.sessionId;
    resumes = undefined;
  }
  let launcher: LauncherIdentity | undefined;
  if (started.life === "alive") {
    ({ launcher } = started.said);
  }
  return {
    session: { id: runs, launcher },
    asked: { resumeId: resumes, succeeds: started.said.succeeds, launcher },
  };
}

export type { AskedSession, CarriedClass, OriginScope };
export {
  carriedClassOf,
  carriedLabelOf,
  GONE_SUMMARY,
  mayAdopt,
  maySweep,
  originScopeOf,
  provenanceOf,
  refusalOf,
  unresolvedWordsOf,
};
