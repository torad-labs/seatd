import type { LogFields } from "#kernel/logger.port.ts";
import type { VerbsInFlight } from "./daemon.types.ts";

/*
 * What the daemon's log says when its main loop ran late (docs/agent-integration.md, section 10.1): how late, the requests it
 * was answering over that stretch by verb, and, with a watchdog armed, how much of the watchdog's limit the lateness
 * used.
 */

/** How late the main loop may run before the daemon says so. */
const LATE_LOOP_MS = 5000;
const MS_PER_S = 1000;
const PERCENT = 100;

/** One stretch the main loop ran late, and what it ran meanwhile. */
interface LateLoop {
  readonly lateMs: number;
  /** The verbs in flight when the stretch began, and the verbs that entered during it. */
  readonly verbs: Readonly<Record<string, number>>;
  /** The watchdog's limit, when one is armed. */
  readonly watchdogLimitMs: number | undefined;
}

interface LateLoopLine {
  readonly message: string;
  readonly fields: LogFields;
}

/** Every verb in flight at `before`, with every verb that entered between `before` and `after`, counted by name. */
function verbsOver(before: VerbsInFlight, after: VerbsInFlight): Readonly<Record<string, number>> {
  const counts = new Map<string, number>(Object.entries(before.running));
  for (const [verb, total] of Object.entries(after.entered)) {
    const since = total - (before.entered[verb] ?? 0);
    if (since > 0) {
      counts.set(verb, (counts.get(verb) ?? 0) + since);
    }
  }
  return Object.fromEntries([...counts].sort(([left], [right]) => left.localeCompare(right)));
}

function seconds(ms: number): string {
  return `${Number((ms / MS_PER_S).toFixed(1))} s`;
}

function answeringOf(verbs: Readonly<Record<string, number>>): string {
  const named = Object.entries(verbs).map(([verb, count]) => `${verb} (${count})`);
  if (named.length === 0) {
    return "it was answering no request";
  }
  return `it was answering ${named.join(", ")}`;
}

function lateLoopLine(late: LateLoop): LateLoopLine {
  const lateMs = Math.round(late.lateMs);
  const head = `the daemon's main loop ran ${seconds(lateMs)} late; ${answeringOf(late.verbs)}`;
  if (late.watchdogLimitMs === undefined) {
    return { message: `${head}; no watchdog is armed`, fields: { lateMs, verbs: late.verbs } };
  }
  const share = Math.round((lateMs / late.watchdogLimitMs) * PERCENT) / PERCENT;
  const limit = seconds(late.watchdogLimitMs);
  return {
    message: `${head}; the watchdog's limit is ${limit}, and this used ${Math.round(share * PERCENT)}% of it`,
    fields: { lateMs, verbs: late.verbs, watchdogLimitMs: late.watchdogLimitMs, watchdogShare: share },
  };
}

export { LATE_LOOP_MS, lateLoopLine, verbsOver };
