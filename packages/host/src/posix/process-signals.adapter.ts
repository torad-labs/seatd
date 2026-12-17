import {
  deliveryOf,
  groupPresenceOf,
  isProcessNumber,
  type KillAnswer,
  killAnswerOf,
  presenceAfter,
} from "../kill-answers.ts";
import type { ProcessFacts, ProcessIdentity, Read } from "../process-facts.port.ts";
import type {
  Delivery,
  ExactProcess,
  GroupPresence,
  PidOnly,
  Presence,
  ProcessSignals,
  SessionChild,
} from "../process-signals.port.ts";

/*
 * The one place seatd calls kill(2) by number (process-signals.port.ts), on Linux and macOS alike, whose kill(2) is
 * the same call with the same answers. Each answer is read in kill-answers.ts. A thrown error that is not the system's
 * refusal (Bun refuses a pid `pid_t` cannot hold, or a signal name it does not know, before any call) is a defect of
 * the caller's and is thrown on: every pid is checked to be one first.
 */

/** The system's code on a refused call, or nothing when the error is not the system's. */
function systemCodeOf(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string" && "errno" in error) {
    return error.code;
  }
  return undefined;
}

/** Asks kill(2) to send `signal` to `target`, a pid or a negated group, and answers what it said. */
function killAnswer(target: number, signal: string | 0): KillAnswer {
  try {
    process.kill(target, signal);
    return "taken";
  } catch (error: unknown) {
    const code = systemCodeOf(error);
    if (code === undefined) {
      throw error;
    }
    return killAnswerOf(code);
  }
}

const NOT_A_PROCESS: Read<ExactProcess> = { kind: "unreadable", reason: "the number names no one process" };
const NOT_SIGNALLABLE: Read<ExactProcess> = { kind: "unreadable", reason: "this user may not signal it" };

function lifeOf(facts: Pick<ProcessFacts, "identity">, pid: number): Read<ExactProcess> {
  if (!isProcessNumber(pid)) {
    return NOT_A_PROCESS;
  }
  const answer = killAnswer(pid, 0);
  if (answer === "ESRCH") {
    return { kind: "absent" };
  }
  if (answer === "EPERM") {
    return NOT_SIGNALLABLE;
  }
  if (answer !== "taken") {
    return { kind: "unreadable", reason: `the system answered ${answer}` };
  }
  const identity = facts.identity(pid);
  if (identity.kind !== "known") {
    return identity;
  }
  return { kind: "known", value: { pid, start: identity.value.start } };
}

function presenceOf(facts: Pick<ProcessFacts, "identity">, target: ExactProcess | PidOnly): Presence {
  if (!isProcessNumber(target.pid)) {
    return "unknown";
  }
  return presenceAfter(killAnswer(target.pid, 0), {
    target,
    identity: (pid: number): Read<ProcessIdentity> => facts.identity(pid),
  });
}

function signalExactly(
  facts: Pick<ProcessFacts, "identity">,
  sending: { readonly target: ExactProcess; readonly signal: string },
): Delivery {
  const { target, signal } = sending;
  const presence = presenceOf(facts, target);
  if (presence !== "alive") {
    return presence;
  }
  return deliveryOf(killAnswer(target.pid, signal));
}

function signalGroupOf(
  facts: Pick<ProcessFacts, "fact">,
  sending: { readonly member: ExactProcess; readonly pgid: number; readonly signal: string },
): Delivery {
  const { member, pgid, signal } = sending;
  if (!(isProcessNumber(member.pid) && isProcessNumber(pgid))) {
    return "unknown";
  }
  const fact = facts.fact(member.pid);
  if (fact.kind === "unreadable") {
    return "unknown";
  }
  if (fact.kind === "absent" || fact.value.start !== member.start) {
    return "gone";
  }
  if (fact.value.group !== pgid) {
    return "refused";
  }
  return deliveryOf(killAnswer(-pgid, signal));
}

function signalChildGroup(child: SessionChild, signal: string): Delivery {
  if (child.exitCode !== null || child.signalCode !== null) {
    return "gone";
  }
  if (!isProcessNumber(child.pid)) {
    return "unknown";
  }
  return deliveryOf(killAnswer(-child.pid, signal));
}

/** Presence and signals over kill(2) and the host's facts, which name each life of a pid by its start. */
export function createProcessSignals(deps: {
  readonly facts: Pick<ProcessFacts, "fact" | "identity">;
}): ProcessSignals {
  const { facts } = deps;
  return {
    lifeOf: (pid: number): Read<ExactProcess> => lifeOf(facts, pid),
    presenceOf: (target: ExactProcess | PidOnly): Presence => presenceOf(facts, target),
    signal: (target: ExactProcess, signal: string): Delivery => signalExactly(facts, { target, signal }),
    groupPresenceOf: (pgid: number): GroupPresence => {
      if (!isProcessNumber(pgid)) {
        return "unknown";
      }
      return groupPresenceOf(killAnswer(-pgid, 0));
    },
    signalGroupOf: (
      member: ExactProcess,
      group: { readonly pgid: number; readonly signal: string },
    ): Delivery => signalGroupOf(facts, { member, ...group }),
    signalChildGroup,
  };
}
