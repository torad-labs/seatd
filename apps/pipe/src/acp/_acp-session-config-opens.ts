import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import { CLOSED_BEFORE_ANSWER, CLOSED_UNANSWERED } from "./acp-control.policy.ts";

/*
 * Which of `agy`'s configuration requests were an open's own, read from the agent's side of a session-model run. An
 * open asks for its model and level right after `agy` answers it (`applyInitialConfig`), before anything else reaches
 * `agy`: a request counts as the open's when it is that launch's first for its option and nothing but other such
 * requests, or lines written to Desktop, came between `agy`'s answer to the open and it. A request made later on a
 * running `agy`, even its first for that option, is not the open's.
 */

/** A tracker fed every trace event in order, saying of each whether it is a configuration request an open made. */
function openConfigTracker(): (event: TraceEvent) => boolean {
  const asked = new Set<string>();
  let opening: number | undefined;
  return (event: TraceEvent): boolean => {
    if (event.kind === "opened") {
      opening = event.launch;
      return false;
    }
    if (event.kind === "config") {
      const key = [event.launch, event.option].join(":");
      const isOpens = opening === event.launch && !asked.has(key);
      asked.add(key);
      return isOpens;
    }
    if (event.kind !== "frame") {
      opening = undefined;
    }
    return false;
  };
}

/** Where in `trace` the configuration requests an open made sit. */
function openConfigsOf(trace: Trace): ReadonlySet<number> {
  const isOpens = openConfigTracker();
  const found = new Set<number>();
  for (const [at, event] of trace.entries()) {
    if (isOpens(event)) {
      found.add(at);
    }
  }
  return found;
}

/**
 * Counts, event by event, the times `agy` could not be started as Desktop sees it: a start that failed, an open that
 * failed on the model it asked for, and an `agy` that exited before answering its open.
 */
function startFailureCounter(): (event: TraceEvent) => number {
  const isOpens = openConfigTracker();
  const opening = new Set<number>();
  let count = 0;
  return (event: TraceEvent): number => {
    const isOpenConfig = isOpens(event);
    if (event.kind === "start_failed" || (event.kind === "exited" && opening.has(event.launch))) {
      count += 1;
    } else if (event.kind === "config" && event.option === "model") {
      count += Number(isOpenConfig && event.refusal !== undefined);
    } else if (event.kind === "open_held") {
      opening.add(event.launch);
    } else if (event.kind === "open_released") {
      opening.delete(event.launch);
    }
    return count;
  };
}

interface TeardownState {
  readonly isInputClosed: boolean;
  readonly last: number | undefined;
  readonly refusedOpen: ReadonlySet<number>;
  readonly exited: ReadonlySet<number>;
  readonly gone: ReadonlySet<number>;
}

/** Whether `launch`'s close is the session's teardown cutting off a pending change, not a failed open or a detached exit. */
function isTeardownClose(walk: TeardownState, launch: number): boolean {
  return (
    walk.isInputClosed &&
    walk.last === launch &&
    !walk.refusedOpen.has(launch) &&
    !walk.exited.has(launch) &&
    !walk.gone.has(launch)
  );
}

/** The session closed while the next `agy` was still being started, and `error` says so: `agy` gave no reason. */
function isCutOffOpening(
  walk: { readonly isInputClosed: boolean; readonly opening: ReadonlySet<number> },
  error: string,
): boolean {
  const isClosing = walk.isInputClosed && walk.opening.size > 0;
  return isClosing && (error === CLOSED_BEFORE_ANSWER || error === CLOSED_UNANSWERED);
}

export { isCutOffOpening, isTeardownClose, openConfigsOf, openConfigTracker, startFailureCounter };
