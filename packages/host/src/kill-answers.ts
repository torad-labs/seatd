import type { ProcessIdentity, Read } from "./process-facts.port.ts";
import type { Delivery, ExactProcess, GroupPresence, PidOnly, Presence } from "./process-signals.port.ts";

/*
 * Every answer kill(2) gives, and what each says, in one table: the one place seatd reads them
 * (posix/process-signals.adapter.ts). Nothing here does I/O.
 *
 * kill(2) on Linux and macOS documents three refusals: EINVAL, an invalid signal, which signal 0 and the names seatd
 * sends never are; EPERM, the caller may not signal a process that exists (macOS also answers it for a group whose
 * processes have all exited and are not yet reaped); and ESRCH, no process or group of the number. A Linux security
 * module may refuse on its own account: SELinux answers EACCES for the existence test (PROCESS__SIGNULL), and AppArmor
 * EACCES, or ENOENT for a rule it hides; the audit subsystem may fail with ENOMEM. None of those says whether the
 * process is there. Any code the table does not name is `unlisted`, which says nothing either.
 */

/** An answer kill(2) gave: it took the signal, or the code it refused with. */
type KillAnswer = "taken" | "ESRCH" | "EPERM" | "EINVAL" | "EACCES" | "ENOENT" | "ENOMEM" | "unlisted";

/** What an answer says of the number: the system has a process (or group) of it, has none, or does not say. */
type Holding = "has" | "hasNone" | "unsaid";

/** The largest pid `pid_t` holds, on both platforms. */
const LARGEST_PID = 2_147_483_647;

/** The refusals the table names by their code. */
const LISTED_CODES: ReadonlySet<string> = new Set(["ESRCH", "EPERM", "EINVAL", "EACCES", "ENOENT", "ENOMEM"]);

function isListed(code: string): code is Exclude<KillAnswer, "taken" | "unlisted"> {
  return LISTED_CODES.has(code);
}

/** The answer a refusal's code is, the codes the table does not name being `unlisted`. */
export function killAnswerOf(code: string): KillAnswer {
  if (isListed(code)) {
    return code;
  }
  return "unlisted";
}

/** What `answer` says of the system's process or group of the number: the table, one reading for every answer. */
export function holdingOf(answer: KillAnswer): Holding {
  switch (answer) {
    case "taken":
    case "EPERM":
      return "has";
    case "ESRCH":
      return "hasNone";
    case "EINVAL":
    case "EACCES":
    case "ENOENT":
    case "ENOMEM":
    case "unlisted":
      return "unsaid";
    default: {
      const unreachable: never = answer;
      throw new Error(`kill(2) gave an answer this table does not read: ${String(unreachable)}`);
    }
  }
}

/** Whether `pid` is a number the kernel can give one process: 0, -1 and negatives name groups or every process. */
export function isProcessNumber(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 0 && pid <= LARGEST_PID;
}

/**
 * Whether kill(2) can be asked of the group `pgid`. It is given a group as its number negated, and -1 means every
 * process this user may signal, so it can never be asked of group 1.
 */
export function isGroupNumber(pgid: number): boolean {
  return isProcessNumber(pgid) && pgid > 1;
}

/**
 * Whether `target` is still there, from the system's answer to the existence test and, when it has a process of the
 * number, one read of that process's start. A target known by its pid alone is never `alive`. A start that differs is
 * another life: `gone`. A process the system has but the host's table shows no live row of is `gone` where the table
 * shows its row exited, every thread of it ended (`isExitedUnreaped`): a zombie of that life, or of a later one, so
 * that life is over either way, and the zombie's start is never needed. Any other such process (one whose first thread
 * exited while another runs, one that ended between the reads, one the table hides from this user, or a table that is
 * not this process's) says nothing: `unknown`.
 */
export function presenceAfter(
  answer: KillAnswer,
  read: {
    readonly target: ExactProcess | PidOnly;
    identity(pid: number): Read<ProcessIdentity>;
    isExitedUnreaped(pid: number): boolean;
  },
): Presence {
  const holding = holdingOf(answer);
  if (holding === "hasNone") {
    return "gone";
  }
  const { target } = read;
  if (holding === "unsaid" || target.start === undefined) {
    return "unknown";
  }
  const identity = read.identity(target.pid);
  if (identity.kind === "absent" && read.isExitedUnreaped(target.pid)) {
    return "gone";
  }
  if (identity.kind !== "known") {
    return "unknown";
  }
  if (identity.value.start !== target.start) {
    return "gone";
  }
  return "alive";
}

/** What became of a signal the system answered with `answer`. */
export function deliveryOf(answer: KillAnswer): Exclude<Delivery, "unknown"> {
  if (answer === "taken") {
    return "sent";
  }
  if (holdingOf(answer) === "hasNone") {
    return "gone";
  }
  return "refused";
}

/** What the existence test of a group says of it. */
export function groupPresenceOf(answer: KillAnswer): GroupPresence {
  const holding = holdingOf(answer);
  if (holding === "has") {
    return "known";
  }
  if (holding === "hasNone") {
    return "gone";
  }
  return "unknown";
}

export type { Holding, KillAnswer };
