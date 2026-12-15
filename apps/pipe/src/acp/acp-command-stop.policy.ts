import type { ProcessFact, Read } from "@seatd/host/process-facts.port";
import type { ArrivalForm } from "./acp-launch-identity.policy.ts";

/*
 * What a command stop may conclude about the process group of a witnessed launch (`acp-command-stop.adapter.ts`), from
 * what the host says of it. Nothing here does I/O.
 *
 * The witness names a launch by its shell's pid and the start of that pid's life. Everything is concluded from one
 * read of that pid, which carries its start and its group together: two reads could each see another life of the
 * pid. Only a start in the form this host writes its own in names one life (`acp-launch-identity.policy.ts`); a
 * start to the second never says a process is the launch's, so it never authorizes a signal.
 *
 * A pid and a start name a process only in the pid space and on the boot they were recorded in. So before anything
 * is read of the pid, the record must be one this host can answer for: recorded in this pid space on this boot, both
 * positively known, and in the host's own form. A record short of that is `unverified` whatever the pid shows, a pid
 * that is not there included: nothing is concluded of its group, neither that it runs nor that it is gone.
 *
 * A group is named by a number alone once its leader is not the witnessed shell. That such a group has ended is said
 * only on the process table's own evidence (`groupMembersOf`), never because the leader went.
 */

const DEFUNCT_STATE = /^Z/u;
const PS_ROW = /^\s*(?<pid>\d+)\s+(?<pgid>\d+)\s+(?<stat>\S+)\s*$/u;

/** A launch as its witness recorded it (`acp-launch-identity.policy.ts`). */
interface WitnessedLaunch {
  readonly pid: number;
  readonly start: string;
  readonly form: ArrivalForm;
}

/**
 * The witnessed launch's process group: `live` is the group the witnessed shell still leads, that very life of its
 * pid; `leaderless` is a group of that number the witnessed shell does not lead (no live process has the pid, or
 * another life of it does), whose members the process table must answer for; `unverified` is anything the host would
 * not say, a record this host cannot answer for (another or an unknown boot or pid space, or a start in a form that
 * names no one life here), or a shell that leads no group of its own.
 */
type WitnessedGroup =
  | { readonly kind: "live"; readonly pgid: number }
  | { readonly kind: "leaderless"; readonly pgid: number; readonly why: "absent" | "replaced" }
  | { readonly kind: "unverified"; readonly reason: string };

/** Why a launch whose shell may still run is not verified, as a stop's log says it. */
const UNVERIFIED: Readonly<Record<"scope" | "form" | "group", string>> = {
  scope: "the boot or the pid space its launch was recorded in is not known to be this host's",
  form: "its start was not recorded in the form that names one life of a pid on this host",
  group: "the witnessed shell does not lead a process group of its own",
};

/**
 * How the host that is asked stands to the one the launch was recorded on (`originScopeOf`,
 * `acp-carried-launches.policy.ts`): only `same`, the same pid space on the same boot with both known, is a host
 * that can answer for the recorded pid.
 */
type RecordScope = "same" | "rebooted" | "unknown";

function witnessedGroupOf(
  launch: WitnessedLaunch,
  read: {
    /** The one read of the recorded pid: its start and its group together. */
    readonly fact: Read<ProcessFact>;
    /** The form this host writes its own starts in (`ownFormOf`). */
    readonly ownForm: ArrivalForm | undefined;
    /** Whether this host is the one the launch was recorded on. */
    readonly scope: RecordScope;
  },
): WitnessedGroup {
  const { fact, ownForm } = read;
  if (read.scope !== "same") {
    return { kind: "unverified", reason: UNVERIFIED.scope };
  }
  if (ownForm === undefined || launch.form !== ownForm) {
    return { kind: "unverified", reason: UNVERIFIED.form };
  }
  if (fact.kind === "unreadable") {
    return { kind: "unverified", reason: fact.reason };
  }
  if (fact.kind === "absent") {
    return { kind: "leaderless", pgid: launch.pid, why: "absent" };
  }
  if (fact.value.start !== launch.start) {
    return { kind: "leaderless", pgid: launch.pid, why: "replaced" };
  }
  if (fact.value.group !== launch.pid) {
    return { kind: "unverified", reason: UNVERIFIED.group };
  }
  return { kind: "live", pgid: launch.pid };
}

/** One process as `ps -A -o pid=,pgid=,stat=` lists it. */
interface ProcessRow {
  readonly pid: number;
  readonly pgid: number;
  readonly state: string;
}

/** That listing as rows, every user's processes; nothing when any line of it is not a row, or it lists none. */
function processRowsOf(text: string): readonly ProcessRow[] | undefined {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length > 0) {
      const fields = PS_ROW.exec(line)?.groups;
      if (fields === undefined) {
        return undefined;
      }
      rows.push({ pid: Number(fields.pid), pgid: Number(fields.pgid), state: fields.stat ?? "" });
    }
  }
  if (rows.length === 0) {
    return undefined;
  }
  return rows;
}

/** The first process of a pid space, which every listing of all of it holds. */
const FIRST_PID = 1;

/**
 * A listing of every process as a whole table: its rows, or nothing when it is not one. A whole table lists the
 * process that asked for it, so one that leaves it out was cut short, or is of another pid space. It lists the first
 * process of the pid space, which a listing of this user's processes alone does not, so one without it shows less
 * than the system has. And it lists each pid once: one that lists a pid twice contradicts itself.
 *
 * A whole table is still one moment's listing. It can be cut short after these rows, or be read while a group forks,
 * and so miss a process that runs (`confirmedExitOf`).
 */
function wholeTableOf(text: string, ownPid: number): readonly ProcessRow[] | undefined {
  const rows = processRowsOf(text);
  if (rows === undefined) {
    return undefined;
  }
  const pids = new Set(rows.map((row) => row.pid));
  if (pids.size !== rows.length || !pids.has(ownPid) || !pids.has(FIRST_PID)) {
    return undefined;
  }
  return rows;
}

/**
 * What a listing says of a group: `running` when a member still runs; `exited` when it lists members and every one
 * has exited and waits to be reaped (state `Z`); `unlisted` when it lists no member at all, which proves nothing of a
 * group the system knows.
 */
function groupMembersOf(rows: readonly ProcessRow[], pgid: number): "running" | "exited" | "unlisted" {
  const members = rows.filter((row) => row.pgid === pgid);
  if (members.length === 0) {
    return "unlisted";
  }
  if (members.some((row) => !DEFUNCT_STATE.test(row.state))) {
    return "running";
  }
  return "exited";
}

/**
 * What a second listing, read after the first had answered, says of a group whose every member the first listed had
 * exited. One listing that shows only exited members is not yet evidence that none runs: it may have missed one. So
 * the exit is `exited` only when the second lists nothing of the group that the first did not, and nothing running;
 * `running` when it lists a member that runs; `unlisted` when it lists none of the group, which the system must then
 * answer for; and `unsettled` when it could not be read, or lists a member the first did not have.
 */
function confirmedExitOf(read: {
  readonly first: readonly ProcessRow[];
  readonly second: readonly ProcessRow[] | undefined;
  readonly pgid: number;
}): "running" | "exited" | "unlisted" | "unsettled" {
  const { first, second, pgid } = read;
  if (second === undefined) {
    return "unsettled";
  }
  const members = groupMembersOf(second, pgid);
  if (members !== "exited") {
    return members;
  }
  const before = new Set(first.filter((row) => row.pgid === pgid).map((row) => row.pid));
  if (second.some((row) => row.pgid === pgid && !before.has(row.pid))) {
    return "unsettled";
  }
  return "exited";
}

export type { ProcessRow, RecordScope, WitnessedGroup, WitnessedLaunch };
export { confirmedExitOf, groupMembersOf, processRowsOf, wholeTableOf, witnessedGroupOf };
