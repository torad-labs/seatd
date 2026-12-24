import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";

/*
 * Which process started a `seatd-pipe --agy` translator, as the launcher itself says it. A launcher gives the
 * translator it starts its own pid and the start the host keeps for that pid (`--agy-launcher=<pid>.<start>`), on the
 * translator's arguments and nowhere else: arguments are given to one process, while a variable of the environment is
 * inherited by everything started under it, a translator of another session nested in this one among them.
 *
 * The translator reads the host for that pid before it waits on anything, and again as long as it runs
 * (`acp-parent-watch.adapter.ts`). The launcher is alive only while the host answers for that pid with that very
 * start: no process, or another life of the pid, is a launcher that has died. A host that does not answer for the
 * pid has not said the launcher lives, and nothing is done on its behalf that needs it alive: a session is not kept
 * for it, and no conversation is handed on under it. This holds when a wrapper stands between the two, where the
 * translator's parent is the wrapper and says nothing of the launcher.
 *
 * At a clear the launcher starts a new translator for a new conversation, and tells it which conversation it
 * succeeds (`--agy-succeeds=<session id>`): the commands the earlier conversation left running are then the new
 * one's to account for (`acp-carried-launches.policy.ts`).
 */

const AGY_LAUNCHER_FLAG = "--agy-launcher";
const AGY_SUCCEEDS_FLAG = "--agy-succeeds";
/** The flags a launcher speaks to its translator by. */
type LauncherFlag = typeof AGY_LAUNCHER_FLAG | typeof AGY_SUCCEEDS_FLAG;
const LAUNCHER_FLAGS: readonly LauncherFlag[] = [AGY_LAUNCHER_FLAG, AGY_SUCCEEDS_FLAG];

/** A pid and a host's own start: positive decimals, the start as `@seatd/host/process-start` writes one. */
const LAUNCHER_WORD = /^(?<pid>[1-9]\d{0,9})\.(?<start>[1-9]\d{0,31})$/u;

/** One life of the launcher's pid. The start is compared for equality and never computed with. */
interface LauncherIdentity {
  readonly pid: number;
  readonly start: string;
}

function launcherWordOf(launcher: LauncherIdentity): string {
  return `${launcher.pid}.${launcher.start}`;
}

/** The launcher a flag's word names; none for a word that is not a pid and a start, which names no process. */
function launcherOfWord(word: string | undefined): LauncherIdentity | undefined {
  const fields = LAUNCHER_WORD.exec(word ?? "")?.groups;
  const pid = Number(fields?.pid);
  const start = fields?.start;
  if (start === undefined || !Number.isSafeInteger(pid) || pid <= 1) {
    return undefined;
  }
  return { pid, start };
}

/**
 * What a launcher said to the translator it started. `launcher` and `succeeds` are what it said in one usable way,
 * and none otherwise. `unsettled` names the flags it gave that say no one thing: given empty, given two different
 * ways, or, of the launcher, in a word that is no pid and start. Those are kept apart from a flag never given. A
 * translator told something it cannot read was still told something: what was meant is not known, and it is neither
 * guessed nor taken for nothing said (`provenanceOf`, `acp-carried-launches.policy.ts`).
 */
interface LauncherSaid {
  readonly launcher: LauncherIdentity | undefined;
  /** The conversation this one was begun in place of at a clear. */
  readonly succeeds: string | undefined;
  readonly unsettled: readonly LauncherFlag[];
}

/** What one flag said: never given, one thing, or given and saying no one thing. The three are never folded. */
type Told =
  | { readonly kind: "unsaid" }
  | { readonly kind: "one"; readonly value: string }
  | { readonly kind: "unsettled" };

function toldBy(list: readonly string[] | undefined): Told {
  const [first] = list ?? [];
  if (first === undefined) {
    return { kind: "unsaid" };
  }
  if (first.trim().length === 0 || list?.some((value) => value !== first) === true) {
    return { kind: "unsettled" };
  }
  return { kind: "one", value: first };
}

/** What the launcher said, from the values of the translator's own flags. */
function launcherSaidOf(values: ReadonlyMap<string, readonly string[]>): LauncherSaid {
  const told = {
    launcher: toldBy(values.get(AGY_LAUNCHER_FLAG)),
    succeeds: toldBy(values.get(AGY_SUCCEEDS_FLAG)),
  };
  const unsettled: LauncherFlag[] = [];
  let launcher: LauncherIdentity | undefined;
  if (told.launcher.kind === "one") {
    launcher = launcherOfWord(told.launcher.value);
  }
  if (told.launcher.kind !== "unsaid" && launcher === undefined) {
    unsettled.push(AGY_LAUNCHER_FLAG);
  }
  let succeeds: string | undefined;
  if (told.succeeds.kind === "one") {
    succeeds = told.succeeds.value;
  } else if (told.succeeds.kind === "unsettled") {
    unsettled.push(AGY_SUCCEEDS_FLAG);
  }
  return { launcher, succeeds, unsettled };
}

/**
 * What one read of the host says of the launcher: `alive` is that very life of its pid; `gone` is no such process,
 * or another life of the pid; `unread` is a host that did not answer, which says neither.
 */
type LauncherLife = "alive" | "gone" | "unread";

function launcherLifeOf(launcher: LauncherIdentity, read: Read<ProcessIdentity>): LauncherLife {
  if (read.kind === "unreadable") {
    return "unread";
  }
  if (read.kind === "absent" || read.value.start !== launcher.start) {
    return "gone";
  }
  return "alive";
}

/** The flags a launcher gives an `agy` translator it starts: itself, and at a clear the conversation left. */
function launcherFlagsOf(told: {
  readonly launcher: LauncherIdentity | undefined;
  readonly succeeds?: string | undefined;
}): readonly string[] {
  const { launcher, succeeds } = told;
  if (launcher === undefined) {
    // A conversation is handed on only by a launcher the translator can check.
    return [];
  }
  const flags = [`${AGY_LAUNCHER_FLAG}=${launcherWordOf(launcher)}`];
  if (succeeds !== undefined && succeeds.length > 0) {
    flags.push(`${AGY_SUCCEEDS_FLAG}=${succeeds}`);
  }
  return flags;
}

export type { LauncherFlag, LauncherIdentity, LauncherLife, LauncherSaid };
export { LAUNCHER_FLAGS, launcherFlagsOf, launcherLifeOf, launcherOfWord, launcherSaidOf, launcherWordOf };
