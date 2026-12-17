import {
  deliveryOf,
  groupPresenceOf,
  isProcessNumber,
  type KillAnswer,
  presenceAfter,
} from "./kill-answers.ts";
import type { ProcessFacts, ProcessIdentity, Read } from "./process-facts.port.ts";
import type {
  Delivery,
  ExactProcess,
  GroupPresence,
  PidOnly,
  Presence,
  ProcessGroup,
  ProcessSignals,
} from "./process-signals.port.ts";
import type { ProcessStart } from "./process-start.ts";

/*
 * What every ProcessSignals answers, written once over the two things a host gives it: kill(2) and its process
 * table. The posix adapter gives the running kernel's; the memory host gives its own; both answer through these rules,
 * so the same situation reads the same on each (process-signals.contract.ts). Nothing here does I/O.
 */

/** What the rules ask of a host: kill(2), answered as kill-answers.ts reads it, and its process table. */
interface SignalKernel {
  kill(target: number, signal: string | 0): KillAnswer;
  readonly facts: Pick<ProcessFacts, "fact" | "identity" | "inGroup" | "exited">;
}

/** Whether a group is the caller's to signal: `ours`, `gone`, or `unknown` when the host does not say. */
type Reach = "ours" | "gone" | "unknown";

const NOT_A_PROCESS: Read<ExactProcess> = { kind: "unreadable", reason: "the number names no one process" };
const NOT_SIGNALLABLE: Read<ExactProcess> = { kind: "unreadable", reason: "this user may not signal it" };
const EXIT_UNSHOWN: Read<ProcessStart> = {
  kind: "unreadable",
  reason: "this host does not show the row of a process that exited unreaped",
};
const CONTRADICTION: Read<ExactProcess> = {
  kind: "unreadable",
  reason: "the system has a process of the number that the process table shows no live row of",
};

function lifeOf(kernel: SignalKernel, pid: number): Read<ExactProcess> {
  if (!isProcessNumber(pid)) {
    return NOT_A_PROCESS;
  }
  const answer = kernel.kill(pid, 0);
  if (answer === "ESRCH") {
    return { kind: "absent" };
  }
  if (answer === "EPERM") {
    return NOT_SIGNALLABLE;
  }
  if (answer !== "taken") {
    return { kind: "unreadable", reason: `the system answered ${answer}` };
  }
  const identity = kernel.facts.identity(pid);
  if (identity.kind === "absent") {
    return CONTRADICTION;
  }
  if (identity.kind === "unreadable") {
    return identity;
  }
  return { kind: "known", value: { pid, start: identity.value.start } };
}

/** The start of the exited, unreaped row the host shows for `pid`, where it shows one. */
function exitedOf(kernel: SignalKernel, pid: number): Read<ProcessStart> {
  if (kernel.facts.exited === undefined) {
    return EXIT_UNSHOWN;
  }
  return kernel.facts.exited(pid);
}

function presenceOf(kernel: SignalKernel, target: ExactProcess | PidOnly): Presence {
  if (!isProcessNumber(target.pid)) {
    return "unknown";
  }
  return presenceAfter(kernel.kill(target.pid, 0), {
    target,
    identity: (pid: number): Read<ProcessIdentity> => kernel.facts.identity(pid),
    exited: (pid: number): Read<ProcessStart> => exitedOf(kernel, pid),
  });
}

function signalExactly(
  kernel: SignalKernel,
  sending: { readonly target: ExactProcess; readonly signal: string },
): Delivery {
  const { target, signal } = sending;
  const presence = presenceOf(kernel, target);
  if (presence !== "alive") {
    return presence;
  }
  return deliveryOf(kernel.kill(target.pid, signal));
}

/**
 * Whether the number is still the group's, judged by its leader. No process can be given a group's number while the
 * group has a member, so a number another life holds now means the group has ended. A leader that exited, reaped or
 * not, says nothing of the members it left.
 */
function leaderReach(kernel: SignalKernel, group: ProcessGroup): Reach {
  const { pgid, leader } = group;
  if (leader.kind === "child" && !leader.isReaped) {
    return "ours";
  }
  const holder = kernel.facts.identity(pgid);
  if (holder.kind === "unreadable") {
    return "unknown";
  }
  if (holder.kind === "absent") {
    return "ours";
  }
  if (leader.kind === "child") {
    return "gone";
  }
  if (leader.kind === "life" && holder.value.start !== leader.start) {
    return "gone";
  }
  return "ours";
}

/**
 * Whether the group still has a live member: `gone` only when every process, whoever it runs as, was read and none
 * is in it. A member this user started under another effective user, as under sudo, is still the caller's to signal,
 * so no list of this user's processes can say the group is empty. A process whose group cannot be read may be one, so
 * a table read only in part is never `gone`. A leader that runs in its group is such a member, read first, so that the
 * common stop reads one process and not the whole table.
 */
function memberReach(kernel: SignalKernel, pgid: number): Reach {
  const leader = kernel.facts.fact(pgid);
  if (leader.kind === "known" && leader.value.group === pgid) {
    return "ours";
  }
  const members = kernel.facts.inGroup(pgid);
  if (members.kind !== "known") {
    return "unknown";
  }
  if (members.value.length > 0) {
    return "ours";
  }
  return "gone";
}

/**
 * The group is reached through any live member: sent while one is left, `gone` once none is, and once another life
 * holds the leader's number. A number the host cannot judge is `unknown` and is sent nothing. Members the table cannot
 * show are sent the signal all the same, the number being the group's: kill(2) then says what it reached.
 */
function signalGroup(
  kernel: SignalKernel,
  sending: { readonly group: ProcessGroup; readonly signal: string },
): Delivery {
  const { group, signal } = sending;
  if (!isProcessNumber(group.pgid)) {
    return "unknown";
  }
  const leader = leaderReach(kernel, group);
  if (leader !== "ours") {
    return leader;
  }
  if (memberReach(kernel, group.pgid) === "gone") {
    return "gone";
  }
  return deliveryOf(kernel.kill(-group.pgid, signal));
}

/** Presence and signals over a host's kill(2) and process table. */
export function processSignalsOver(kernel: SignalKernel): ProcessSignals {
  return {
    lifeOf: (pid: number): Read<ExactProcess> => lifeOf(kernel, pid),
    presenceOf: (target: ExactProcess | PidOnly): Presence => presenceOf(kernel, target),
    signal: (target: ExactProcess, signal: string): Delivery => signalExactly(kernel, { target, signal }),
    groupPresenceOf: (pgid: number): GroupPresence => {
      if (!isProcessNumber(pgid)) {
        return "unknown";
      }
      return groupPresenceOf(kernel.kill(-pgid, 0));
    },
    signalGroup: (group: ProcessGroup, signal: string): Delivery => signalGroup(kernel, { group, signal }),
  };
}

export type { SignalKernel };
