import { isProcessNumber } from "@seatd/host/kill-answers";
import type { Holding } from "./held-terminal-entries.service.ts";
import type { HolderProcess, HolderReading } from "./holder-process.types.ts";

/*
 * The holder's process (20-terminal-holder.md section 6.4). This daemon reads the life of the pid the holder's welcome
 * gives, through the host, when the holder answers; the holder itself never says its start, so a holder of any build
 * is named the same way. The life is kept in this daemon's memory alone, never stored or sent, so it is read again,
 * by the same read, after every restart or upgrade of the daemon, and compared only within the run that read it.
 *
 * Past the reconnect window seats end only when the host says no process has the pid: kill(2) answered ESRCH. A holder
 * that has exited and waits to be reaped (a zombie) is one the system still has and its table shows no live row of,
 * which says nothing either way, so it is unknown until it is reaped. A process at the pid under another start is never
 * read as gone: a start read another way would end every seat of a living holder, which cannot be undone, so it is
 * unknown and said. Any read that fails is unknown.
 */

/** Why seats are kept past the window, for each reading that keeps them. */
const KEPT_BECAUSE: Readonly<Record<Exclude<HolderReading, "gone">, string>> = {
  alive:
    "the terminal holder stayed unreachable past the window, but its process is still alive; keeping seats alive and retrying",
  unknown:
    "the terminal holder stayed unreachable past the window, and whether its process is still there cannot be told; keeping seats alive and retrying",
  anotherLife:
    "the terminal holder stayed unreachable past the window, and its pid has a process whose start is not the one read when it answered; whether that is the holder cannot be told; keeping seats alive and retrying",
};

function pidOf(named: HolderProcess): number {
  if (named.kind === "life") {
    return named.life.pid;
  }
  return named.pid;
}

/** The holder's process as this daemon names it when the holder answers with `pid` in its welcome. */
export function holderProcessOf(holding: Holding, pid: number): HolderProcess {
  // A decision about a broken welcome, not a presence answer: a pid that cannot name a process (0, negative, not a
  // whole number, or past what pid_t holds) is a malformed line from the holder. It keeps the answer it had before
  // presence had three values: past the window it reads as gone, so a dead holder's seats are still cleaned up.
  if (!isProcessNumber(pid)) {
    return { kind: "brokenWelcome", pid };
  }
  const life = holding.deps.processes.lifeOf(pid);
  if (life.kind === "known") {
    return { kind: "life", life: life.value };
  }
  return { kind: "pidOnly", pid };
}

/** What the host says of the holder's process now: nothing is known of a holder that never answered. */
export function holderReading(holding: Holding): HolderReading {
  const named = holding.state.holderProcess;
  if (named === undefined) {
    return "unknown";
  }
  if (named.kind === "brokenWelcome") {
    return "gone";
  }
  const pid = pidOf(named);
  const now = holding.deps.processes.lifeOf(pid);
  if (now.kind === "absent") {
    return "gone";
  }
  if (now.kind === "unreadable" || named.kind === "pidOnly") {
    return "unknown";
  }
  if (now.value.start === named.life.start) {
    return "alive";
  }
  return "anotherLife";
}

/** The pid the holder's welcome gave, or nothing for a holder that never answered. */
export function holderPidOf(holding: Holding): number | undefined {
  const named = holding.state.holderProcess;
  if (named === undefined) {
    return undefined;
  }
  return pidOf(named);
}

/** Says, once per outage for each reading, why the seats are kept past the window. */
export function logKept(holding: Holding, reading: Exclude<HolderReading, "gone">): void {
  const { state, deps } = holding;
  const { outage } = state;
  if (outage === undefined || outage.loggedReadings.has(reading)) {
    return;
  }
  outage.loggedReadings.add(reading);
  let presence: "alive" | "unknown" = "unknown";
  if (reading === "alive") {
    presence = "alive";
  }
  deps.logger.warn(KEPT_BECAUSE[reading], {
    pid: holderPidOf(holding),
    presence,
    windowMs: deps.limits.reconnectWindowMs,
  });
}
