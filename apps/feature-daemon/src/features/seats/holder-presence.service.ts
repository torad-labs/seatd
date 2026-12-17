import type { ExactProcess, PidOnly, Presence } from "@seatd/host/process-signals.port";
import type { Holding } from "./held-terminal-entries.service.ts";

/*
 * The holder's process as the host names it (20-terminal-holder.md section 6.4): read by the life of its pid when the
 * holder answers, and asked of again once the holder has been unreachable past the reconnect window. Only `gone` ends
 * seats; an answer that says nothing is never read as gone.
 */

/** Why seats are kept past the window, for each answer that keeps them. */
const KEPT_BECAUSE: Readonly<Record<Exclude<Presence, "gone">, string>> = {
  alive:
    "the terminal holder stayed unreachable past the window, but its process is still alive; keeping seats alive and retrying",
  unknown:
    "the terminal holder stayed unreachable past the window, and whether its process is still there cannot be told; keeping seats alive and retrying",
};

/** The holder's process as the host names it when the holder answers: its life, or its pid alone when unread. */
export function holderProcessOf(holding: Holding, pid: number): ExactProcess | PidOnly {
  const life = holding.deps.processes.lifeOf(pid);
  if (life.kind === "known") {
    return life.value;
  }
  return { pid };
}

/** What the host says of the holder's process now: nothing is known of a holder that never answered. */
export function holderPresence(holding: Holding): Presence {
  const { holderProcess } = holding.state;
  if (holderProcess === undefined) {
    return "unknown";
  }
  return holding.deps.processes.presenceOf(holderProcess);
}

/** Says, once per outage for each answer, why the seats are kept past the window. */
export function logKept(holding: Holding, presence: Exclude<Presence, "gone">): void {
  const { state, deps } = holding;
  const { outage } = state;
  if (outage === undefined || outage.loggedPresences.has(presence)) {
    return;
  }
  outage.loggedPresences.add(presence);
  deps.logger.warn(KEPT_BECAUSE[presence], {
    pid: state.holderProcess?.pid,
    presence,
    windowMs: deps.limits.reconnectWindowMs,
  });
}
