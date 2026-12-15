import type { ProcessFact, ProcessFacts, ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import type { StartForm } from "@seatd/host/process-start";

/*
 * What a command stop may conclude about the process group of a witnessed launch (`acp-command-stop.adapter.ts`), from
 * what the host says of it. Nothing here does I/O.
 *
 * The witness names a launch by its shell's pid and the start of that pid's life. A process group is named by its
 * leader's pid, and a system gives no new process a pid that still names a process, a group or a session (POSIX
 * `fork`). So while the witnessed shell holds its pid, the group of that number is the launch's own; and once another
 * life holds the pid, the launch's group had emptied before. A group whose leader is gone is named by a number alone:
 * its members may be this launch's or another's that the number went to since, and nothing read here tells them apart.
 */

/** A start recorded as the host's own (`/proc/<pid>/stat`); the other form a shim records is a UTC ctime second. */
const START_ITSELF = /^\d+$/u;
const DEFUNCT_STATE = /^Z/u;
const PS_ROW = /^\s*(?<pid>\d+)\s+(?<pgid>\d+)\s+(?<stat>\S+)\s*$/u;

/** A launch as its witness recorded it (`acp-launch-identity.policy.ts`). */
interface WitnessedLaunch {
  readonly pid: number;
  readonly start: string;
}

/** What the host says of the recorded pid, read in one turn with the decision made from it. */
interface LeaderReads {
  readonly identity: Read<ProcessIdentity>;
  readonly fact: Read<ProcessFact>;
}

/**
 * The witnessed launch's process group: `live` is the group the witnessed shell still leads; `gone` is a launch whose
 * pid another life now holds; `leaderless` is a pid no live process holds, whose group the process table must answer
 * for; `unverified` is anything the host would not say, a start recorded in a form this host does not write (so no
 * life of the pid can be told from another), or a shell that leads no group of its own to signal.
 */
type WitnessedGroup =
  | { readonly kind: "live"; readonly pgid: number }
  | { readonly kind: "gone" }
  | { readonly kind: "leaderless"; readonly pgid: number }
  | { readonly kind: "unverified"; readonly reason: string };

/** Why a launch whose shell still runs is not verified, as a stop's log says it. */
const UNVERIFIED: Readonly<Record<"form" | "group", string>> = {
  form: "this host does not write a start in the form the launch's was recorded in",
  group: "the witnessed shell does not lead a process group of its own",
};

/** The form a shim recorded a start in (`acp-launch-witness.policy.ts`, `acp-launch-identity.policy.ts`). */
function recordedFormOf(start: string): StartForm {
  if (START_ITSELF.test(start)) {
    return "start";
  }
  return "utc-ctime-seconds";
}

function witnessedGroupOf(
  launch: WitnessedLaunch,
  reads: LeaderReads,
  startAs: ProcessFacts["startAs"],
): WitnessedGroup {
  const { identity, fact } = reads;
  if (identity.kind === "unreadable") {
    return { kind: "unverified", reason: identity.reason };
  }
  if (identity.kind === "absent") {
    return { kind: "leaderless", pgid: launch.pid };
  }
  const written = startAs(identity.value.start, recordedFormOf(launch.start));
  if (written === undefined) {
    return { kind: "unverified", reason: UNVERIFIED.form };
  }
  if (written !== launch.start) {
    return { kind: "gone" };
  }
  if (fact.kind === "unreadable") {
    return { kind: "unverified", reason: fact.reason };
  }
  if (fact.kind === "absent") {
    return { kind: "leaderless", pgid: launch.pid };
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

/** That listing as rows, every user's processes; a line that is not one is left out. */
function processRowsOf(text: string): readonly ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const fields = PS_ROW.exec(line)?.groups;
    if (fields !== undefined) {
      rows.push({ pid: Number(fields.pid), pgid: Number(fields.pgid), state: fields.stat ?? "" });
    }
  }
  return rows;
}

/** Whether any process of the group still runs: one that has exited and waits to be reaped (state `Z`) does not. */
function hasLiveMember(rows: readonly ProcessRow[], pgid: number): boolean {
  return rows.some((row) => row.pgid === pgid && !DEFUNCT_STATE.test(row.state));
}

export type { LeaderReads, ProcessRow, WitnessedGroup, WitnessedLaunch };
export { hasLiveMember, processRowsOf, witnessedGroupOf };
