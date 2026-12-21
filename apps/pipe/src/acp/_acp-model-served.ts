import type { TraceEvent } from "./_acp-model-trace.ts";
import { SERVED_LOG } from "./acp-served-change.service.ts";

/*
 * When the session began serving a change from its place in the queue, which only its log says: the change then
 * holds nothing a message sent now must wait for, though `agy` may not have been sent it yet (it may wait for an
 * `agy` still opening). Noted on the change's own `control` event, so the trace keeps the order of what crossed its
 * edges and the checks that read which events came next are unchanged.
 */

/** Notes on the change `line` names, if it says one is being served, how many events `trace` holds now. */
function noteServed(trace: TraceEvent[], line: string): void {
  if (!line.startsWith(SERVED_LOG)) {
    return;
  }
  const id = line.slice(SERVED_LOG.length);
  const control = trace.findLast(
    (event: TraceEvent): event is Extract<TraceEvent, { readonly kind: "control" }> =>
      event.kind === "control" && event.id === id && event.servedAt === undefined,
  );
  if (control !== undefined) {
    control.servedAt = trace.length;
  }
}

export { noteServed };
