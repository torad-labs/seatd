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
 * only on the system's own word that it has no group of that number (`groupPresenceOf`), never because the leader
 * went, and never from a listing of processes: a listing can leave a process out, and two that leave out the same
 * one agree.
 */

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

/** What the system says of a process group when asked: it has one of that number, or it has none. */
type GroupPresence = "known" | "gone";

/**
 * What the system's answer to a signal that is none (`kill(-pgid, 0)`) says of the group: `refusal` is the code it
 * refused with, or nothing when it took the signal. `gone` is said on one answer alone, that there is no such group
 * (`ESRCH`). A group it took the signal for is one it has; so is one it would not let be signalled (`EPERM`), which
 * is how macOS answers for a group whose processes have all exited and are not yet reaped. Either may hold no
 * process that still runs, and neither is called gone: the group is gone when the system has forgotten it. Any other
 * refusal is no answer about the group at all.
 */
function groupPresenceOf(refusal: string | undefined): GroupPresence | undefined {
  if (refusal === undefined || refusal === "EPERM") {
    return "known";
  }
  if (refusal === "ESRCH") {
    return "gone";
  }
  return undefined;
}

export type { GroupPresence, RecordScope, WitnessedGroup, WitnessedLaunch };
export { groupPresenceOf, witnessedGroupOf };
