import { namedBy } from "./acp-carried-names.policy.ts";
import {
  bootIdOf,
  type FolderOrigin,
  type FolderOwner,
  type FolderSession,
  isLinuxBootId,
  isMachinePidDomain,
} from "./acp-carried-records.policy.ts";
import { sessionSelectorsOf } from "./acp-claude-flags.policy.ts";
import type { WitnessedGroup } from "./acp-command-stop.policy.ts";
import { type LaunchIdentity, ownFormOf } from "./acp-launch-identity.policy.ts";
import type {
  LauncherFlag,
  LauncherIdentity,
  LauncherLife,
  LauncherSaid,
} from "./acp-launcher-identity.policy.ts";

/*
 * A command that outlives the `agy` connection it was started on (`acp-connection-witnesses.adapter.ts`). Its launch
 * witness's folder is kept, with a record of what the folder is of and one for each row Desktop still shows
 * (`acp-carried-records.policy.ts`), so that the next connection, or the next translator of the same session, can say
 * what became of the command and stop it. Nothing here does I/O: this is what may be concluded from those records.
 *
 * A folder is held by one translator at a time: the one that has its lease, which the host takes back when that
 * translator ends and at no other time (`acp-carried-folders.adapter.ts`). Another translator takes a folder only
 * with that lease in hand, and only as the folder's session goes on (`mayAdopt`): its own launcher is one the host
 * answered for, and it was told one thing of the sessions before it, that it resumes that very session or that the
 * launcher that ran it began this one in its place at a clear. Desktop's own id for a session, a variable of the
 * environment, decides nothing: a translator of another session nested in this one inherits it.
 * What a row's command is doing is read from the operating system each time it is asked (`carriedClassOf`), never
 * from what was true when the record was written.
 *
 * A folder's records are evidence, and so is the folder: neither is given up on a guess. A command is said to have
 * gone only when its launch is proven to be this machine's (`originScopeOf`) and was recorded by this build as one
 * process, and a folder nobody holds is this machine's to remove only on that same proof (`isRecordedHere`).
 * Everything short of it is kept, shown as of a state not known, and sent no signal.
 *
 * What is read has three states, and they are never folded: known to be so, known not to be so, and not known. A
 * boot's identity that is none, a start written in a form that names no one life, and a flag given in no one usable
 * way are each not known. None is taken for a value, and none is taken for nothing having been said.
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
  /** The session it resumes (`--resume` of that one id, and no fork); none when it begins one. */
  readonly resumeId: string | undefined;
  /** The session its launcher says this one was begun in place of, at a clear; none when the launcher said none. */
  readonly succeeds: string | undefined;
  /**
   * The launcher that started it, as the host answered for it at its start: that very life of the pid the launcher
   * said it is. None for a launcher that said nothing of itself, is no such process any more, or could not be read:
   * none of those is a launcher that was checked.
   */
  readonly launcher: LauncherIdentity | undefined;
}

function isSameLauncher(one: LauncherIdentity | undefined, other: LauncherIdentity | undefined): boolean {
  return one !== undefined && other !== undefined && one.pid === other.pid && one.start === other.start;
}

/**
 * Whether the folder's session goes on in the translator that asks. Two things must hold, and neither stands in for
 * the other. The translator's own launcher was checked: a session named by a translator nobody verifiable started
 * hands nothing on, however exactly it is named. And the translator was told one thing of the sessions before it. A
 * resume goes on with the session it names, whatever checked launcher runs it now. A clear goes on only by the
 * launcher's own word and under that very launcher: it ran the folder's session, it outlived the clear, and it is the
 * one that started this translator. A translator that both resumes a session and succeeds one was told two things,
 * and goes on with neither.
 */
function isSuccessor(session: FolderSession, asked: AskedSession): boolean {
  const id = namedBy(session.id);
  if (id === undefined || asked.launcher === undefined) {
    return false;
  }
  if (asked.resumeId !== undefined && asked.succeeds !== undefined) {
    return false;
  }
  if (asked.resumeId !== undefined) {
    return id === asked.resumeId;
  }
  return id === asked.succeeds && isSameLauncher(session.launcher, asked.launcher);
}

/**
 * Whether a translator that has a folder's lease may keep the folder as its own. The folder's launches must have been
 * recorded in the pid space this translator reads, and the folder's session must go on in it. Anything less leaves
 * the folder as it was.
 */
function mayAdopt(owner: FolderOwner, asked: AskedSession & Pick<FolderOrigin, "pidDomain">): boolean {
  const recorded = namedBy(owner.origin.pidDomain);
  if (recorded === undefined || recorded !== namedBy(asked.pidDomain)) {
    return false;
  }
  return isSuccessor(owner.session, asked);
}

/** Why a carried command's state is not known; `historyLost`: what an earlier Stop did to it is lost. */
type UnresolvedReason = "olderBuild" | "unidentified" | "ambiguous" | "unverified" | "historyLost";

/** The stop outcomes that signal nothing (`CommandStop`, `acp-session-deps.types.ts`). */
type CarriedRefusal = "none" | "unversioned" | "unidentified" | "ambiguous" | "unverified";

const REFUSALS: Readonly<Record<UnresolvedReason, CarriedRefusal>> = {
  olderBuild: "unversioned",
  unidentified: "unidentified",
  ambiguous: "ambiguous",
  unverified: "unverified",
  historyLost: "unverified",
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

/** The form a launch on such a machine is recorded in: Linux's own, which names one life of a pid on one boot. */
const MACHINE_START_FORM = ownFormOf("linux");

/**
 * How the host a translator runs on stands to the one a folder's launches were recorded on. `same` is the same pid
 * space on the same boot, both positively known: a boot's identity is made anew at each boot, so no two machines
 * share one. `rebooted` is another boot of this very machine, which no process of the folder's outlived: the same
 * pid space, and one whose name says which machine it is of. `unknown` is everything else: two unknowns that happen
 * to be equal, and another boot in a pid space that names no machine, where the folder may as well be another
 * machine's (a root that is shared, or was moved) with its commands running there.
 *
 * A boot is known only by an identity a platform writes (`bootIdOf`), on the record's side and the host's alike:
 * text that is none, empty, cut short or a placeholder among it, is not another boot, is not the same boot either,
 * and proves no reboot. A reboot is proven between two boots Linux's kernel made (`isLinuxBootId`), in a pid space
 * named after a machine a system set (`isMachinePidDomain`), since Linux's is the pid space that names its machine:
 * one named after a placeholder names none, as every Mac's names none.
 */
type OriginScope = "same" | "rebooted" | "unknown";

function originScopeOf(origin: FolderOrigin, host: FolderOrigin): OriginScope {
  const recorded = bootIdOf(origin.bootId);
  const here = bootIdOf(host.bootId);
  const space = namedBy(origin.pidDomain);
  if (
    space === undefined ||
    space !== namedBy(host.pidDomain) ||
    recorded === undefined ||
    here === undefined
  ) {
    return "unknown";
  }
  if (recorded === here) {
    return "same";
  }
  if (isMachinePidDomain(space) && isLinuxBootId(recorded) && isLinuxBootId(here)) {
    return "rebooted";
  }
  return "unknown";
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
 * `gone` is said only on positive evidence, and only of a launch this build recorded as one process: this machine
 * has rebooted since, or the recorded shell does not lead its group and the process table says no process of that
 * group is left. A recorded shell that is merely not the one running under its pid now proves nothing of what it
 * left behind. A record that names no one process, or is an older build's, says nothing of which command it was, so
 * it is not called gone after a reboot either: what it is evidence of stays unknown. Nor is one whose start is not
 * in the form the proven machine writes: a start to the second names no one life, and another platform's form was
 * not written on this machine, so neither is evidence of a process this machine's reboot ended.
 */
function carriedClassOf(read: CarriedRead): CarriedClass {
  const { launch, group } = read;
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
  if (read.scope === "rebooted") {
    if (launch.kind !== "one" || launch.form !== MACHINE_START_FORM) {
      return unresolved("unverified");
    }
    return { kind: "gone" };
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
  historyLost: "State unknown: what an earlier Stop did to it was lost, so it is not stopped again.",
};

function unresolvedWordsOf(reason: UnresolvedReason): string {
  return UNRESOLVED_WORDS[reason];
}

/**
 * Whether a folder nobody holds is this machine's to remove at all: its launches were recorded here, on this boot
 * or an earlier one, by positive proof. A folder that may be another machine's is kept whatever it records, and
 * though it records nothing: whoever holds it may run where this host cannot see its lease.
 */
function isRecordedHere(scope: OriginScope): boolean {
  return scope !== "unknown";
}

/**
 * Whether a folder nobody will take over may be removed: every command it records, for a row or for none, is
 * verified gone. One command not verified keeps the folder. So do a folder that is not this machine's to remove
 * (`isRecordedHere`) and one whose records could not all be read: its caller decides both before this is asked.
 */
function maySweep(commands: readonly CarriedClass[]): boolean {
  return commands.every((command) => command.kind === "gone");
}

/** What a translator was started with, as far as the sessions before it go. Its environment is no part of it. */
interface StartedWith {
  readonly resume: string | undefined;
  readonly sessionId: string | undefined;
  /** The arguments Desktop gave `claude`, read for what qualifies the resume: a fork, or a second session named. */
  readonly argv: readonly string[];
  /** What its launcher said to it, on its own arguments. */
  readonly said: Partial<LauncherSaid>;
  /** What the host answered for the launcher's pid; none when no launcher said which process it is. */
  readonly life: LauncherLife | undefined;
}

/** The flags its launcher gave in no one usable way; none for a translator whose launcher gave none so. */
function unsettledOf(started: StartedWith): readonly LauncherFlag[] {
  return started.said.unsettled ?? [];
}

/** The session a translator runs, as its folders record it, and how it stands to the sessions before it. */
interface Provenance {
  readonly session: FolderSession;
  readonly asked: AskedSession;
}

/**
 * A launcher counts only when the host answered for that very life of its pid: one that could not be checked is no
 * launcher, here and in the folders this translator makes.
 *
 * A fork begins another session from the one it names: that session's commands stay that session's, so a fork goes
 * on with nothing, neither by the resume it qualifies nor by anything its launcher said of a clear. A resume given
 * two sessions names no one session, so it goes on with nothing either: which of the two was meant is not guessed.
 * Nor is a resume given no session it names, empty or with nothing after it, a resume that was not given: the start
 * was told to go on with a session it cannot read, so whatever else it was told, a clear's grant included, hands
 * nothing on beside it.
 *
 * So does a translator whose launcher said anything in no one usable way (`LauncherSaid.unsettled`). Two sessions to
 * succeed are not no session to succeed: the launcher contradicted itself, and a resume that happens to stand beside
 * the contradiction is not believed on its own. The whole start hands nothing on, decided here from its arguments
 * alone, before any folder is looked at.
 */
function provenanceOf(started: StartedWith): Provenance {
  const selectors = sessionSelectorsOf(started.argv);
  let launcher: LauncherIdentity | undefined;
  if (started.life === "alive") {
    ({ launcher } = started.said);
  }
  const nothing: AskedSession = { resumeId: undefined, succeeds: undefined, launcher };
  if (selectors.isFork) {
    return { session: { id: started.sessionId, launcher }, asked: nothing };
  }
  const session: FolderSession = { id: started.resume ?? started.sessionId, launcher };
  if (selectors.isResumeContested || selectors.isResumeUnusable || unsettledOf(started).length > 0) {
    return { session, asked: nothing };
  }
  return { session, asked: { resumeId: started.resume, succeeds: started.said.succeeds, launcher } };
}

/** What is said of a launcher the host did not answer for as the very process it said it is. */
const UNCHECKED_LAUNCHER: Readonly<Record<Exclude<LauncherLife, "alive"> | "unsaid", string>> = {
  unsaid: "no launcher said which process it is",
  gone: "the launcher it was told of is no such process any more",
  unread: "the host did not answer for the launcher it was told of",
};

/**
 * Why a translator that was told of a session before it goes on with none, as its log says it in one line; nothing
 * for one that was told of none, or that may ask for the one it was told of (`provenanceOf`). Every start that is
 * refused what it was told of has a reason here. A fork alone is told of none: it begins a session of its own, which
 * is what was asked, and nothing is said of it. A launcher's flag given in no one usable way is said first, and
 * whatever else was given: it is why nothing is handed on, and what the launcher meant by it is not known.
 *
 * A reason names what was wrong and never what was given: no session's id, no launcher's pid or start, and nothing
 * of a command or a prompt is in it, only the names of the flags.
 */
function refusedSuccessionOf(started: StartedWith): string | undefined {
  const unsettled = unsettledOf(started);
  if (unsettled.length > 0) {
    return `its launcher gave ${unsettled.join(" and ")} empty, more than one way, or in no words that can be read`;
  }
  const selectors = sessionSelectorsOf(started.argv);
  const { succeeds } = started.said;
  if (selectors.isFork) {
    if (succeeds === undefined) {
      return undefined;
    }
    return "it forks a session and was told it succeeds one";
  }
  if (selectors.isResumeContested) {
    return "it was told to resume more than one session";
  }
  if (selectors.isResumeUnusable) {
    return "it was told to resume a session and was given none that can be read";
  }
  if (started.resume === undefined && succeeds === undefined) {
    return undefined;
  }
  if (started.resume !== undefined && succeeds !== undefined) {
    return "it was told both to resume a session and that it succeeds one";
  }
  const { life } = started;
  if (started.said.launcher === undefined || life === undefined) {
    return UNCHECKED_LAUNCHER.unsaid;
  }
  if (life === "alive") {
    return undefined;
  }
  return UNCHECKED_LAUNCHER[life];
}

export type { AskedSession, CarriedClass, OriginScope };
export {
  carriedClassOf,
  carriedLabelOf,
  GONE_SUMMARY,
  isRecordedHere,
  mayAdopt,
  maySweep,
  originScopeOf,
  provenanceOf,
  refusalOf,
  refusedSuccessionOf,
  unresolvedWordsOf,
};
