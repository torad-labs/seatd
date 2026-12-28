import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The changes of Desktop's a message sent now may not pass (`sendNowBarrierOf`, `isSendNowBarrier`): a mode change
 * that waits its turn, and a change of model or effort that waits its turn. A change of model or effort is served
 * from its place in the queue, and once the session began serving it, it holds nothing more, though `agy` may not have
 * been sent it yet and its answer may still be owed: so it stops being one where its `control` event says it was
 * served (`servedAt`). Once answered, none is one.
 */

type ControlEvent = Extract<TraceEvent, { readonly kind: "control" }>;

/** A change a message sent now may not pass: where it was sent, and the request, which says when it was served. */
interface Barrier {
  readonly at: number;
  readonly event: ControlEvent;
}

/** Whether `request` changes the mode, the model, the effort, a folder, or an MCP server. */
function isChange(request: JsonRecord): boolean {
  const subtype = stringField(request, "subtype");
  if (subtype === "apply_flag_settings") {
    return stringField(recordField(request, "settings"), "effortLevel") !== undefined;
  }
  return (
    subtype === "set_permission_mode" ||
    subtype === "set_model" ||
    subtype === "add_directory" ||
    subtype === "mcp_toggle"
  );
}

/**
 * Notes `event`, sent at `at`, among `barriers` if it is a change of mode, model or effort; the same change sent again
 * under the id of one still waiting is served with it, and is no barrier of its own.
 */
function noteBarrier(barriers: Map<string, Barrier>, event: ControlEvent, at: number): void {
  if (!barriers.has(event.id) && isChange(event.request)) {
    barriers.set(event.id, { at, event });
  }
}

/** Whether `barrier` still waits its turn at trace event `now`, counted from one: not yet served by then. */
function isWaitingAt(barrier: Barrier, now: number): boolean {
  const { servedAt } = barrier.event;
  return servedAt === undefined || servedAt >= now;
}

/** The last prompt that carried each Desktop message, over the whole run. */
function lastPromptsOf(trace: Trace): ReadonlyMap<string, number> {
  const last = new Map<string, number>();
  for (const event of trace) {
    if (event.kind === "prompt" && event.message !== undefined) {
      for (const message of [event.message, ...(event.joined ?? [])]) {
        last.set(message, event.prompt);
      }
    }
  }
  return last;
}

export type { Barrier };
export { isWaitingAt, lastPromptsOf, noteBarrier };
