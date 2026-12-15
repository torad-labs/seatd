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
 * not say, a start recorded in a form that names no one life on this host, or a shell that leads no group of its own.
 */
type WitnessedGroup =
  | { readonly kind: "live"; readonly pgid: number }
  | { readonly kind: "leaderless"; readonly pgid: number; readonly why: "absent" | "replaced" }
  | { readonly kind: "unverified"; readonly reason: string };

/** Why a launch whose shell may still run is not verified, as a stop's log says it. */
const UNVERIFIED: Readonly<Record<"form" | "group", string>> = {
  form: "its start was not recorded in the form that names one life of a pid on this host",
  group: "the witnessed shell does not lead a process group of its own",
};

function witnessedGroupOf(
  launch: WitnessedLaunch,
  read: {
    /** The one read of the recorded pid: its start and its group together. */
    readonly fact: Read<ProcessFact>;
    /** The form this host writes its own starts in (`ownFormOf`). */
    readonly ownForm: ArrivalForm | undefined;
  },
): WitnessedGroup {
  const { fact, ownForm } = read;
  if (fact.kind === "unreadable") {
    return { kind: "unverified", reason: fact.reason };
  }
  if (fact.kind === "absent") {
    return { kind: "leaderless", pgid: launch.pid, why: "absent" };
  }
  if (ownForm === undefined || launch.form !== ownForm) {
    return { kind: "unverified", reason: UNVERIFIED.form };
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

/**
 * A listing of every process as a whole table: its rows, or nothing when it is not one. Every whole table lists the
 * process that asked for it, so one that leaves it out was cut short, or is of another pid space.
 */
function wholeTableOf(text: string, ownPid: number): readonly ProcessRow[] | undefined {
  const rows = processRowsOf(text);
  if (rows?.some((row) => row.pid === ownPid) !== true) {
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

export type { ProcessRow, WitnessedGroup, WitnessedLaunch };
export { groupMembersOf, processRowsOf, wholeTableOf, witnessedGroupOf };
