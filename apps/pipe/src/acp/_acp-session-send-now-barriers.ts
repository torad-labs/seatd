import { desktopOf } from "./_acp-model-config.ts";
import type { TraceEvent } from "./_acp-model-trace.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The changes of Desktop's a message sent now may not pass (`sendNowBarrierOf`, `isSendNowBarrier`): a mode change
 * that waits its turn, and a change of model or effort that waits its turn, not yet on its way to `agy`. A change of
 * model or effort is served from its place in the queue, and once `agy` was sent it, it holds nothing more, though its
 * answer may still be owed to Desktop: so it stops being one at the first `config` event that asks `agy` for it. A
 * served change waiting on an `agy` still opening, before that ask, is not seen here and is still counted one.
 */

/** A change a message sent now may not pass: where it was sent, and the option and value it asks `agy` for. */
interface Barrier {
  readonly at: number;
  readonly option: "mode" | "model" | "thought_level";
  readonly value: string;
}

/** The barrier `request` is, sent at `at`; none for a request that is not a change of mode, model or effort. */
function barrierOf(request: JsonRecord, at: number): Barrier | undefined {
  const subtype = stringField(request, "subtype");
  if (subtype === "set_permission_mode") {
    return { at, option: "mode", value: stringField(request, "mode") ?? "" };
  }
  if (subtype === "set_model") {
    return { at, option: "model", value: stringField(request, "model") ?? "" };
  }
  if (subtype === "apply_flag_settings") {
    const effort = stringField(recordField(request, "settings"), "effortLevel");
    if (effort !== undefined) {
      return { at, option: "thought_level", value: effort };
    }
  }
  return undefined;
}

/** Notes the change `request` under `id` among `barriers`, if it is one. */
function noteBarrier(barriers: Map<string, Barrier>, id: string, request: JsonRecord, at: number): void {
  const barrier = barrierOf(request, at);
  if (barrier !== undefined) {
    barriers.set(id, barrier);
  }
}

/** `agy` was asked for a model or level: the first change still waiting for that one is on its way, and holds nothing. */
function noteAsked(
  barriers: Map<string, Barrier>,
  event: Extract<TraceEvent, { readonly kind: "config" }>,
): void {
  const isAskedFor = (barrier: Barrier): boolean =>
    barrier.option === event.option &&
    (barrier.value === event.value ||
      (barrier.option === "model" && barrier.value === desktopOf(event.value)));
  const served = [...barriers].find(([, barrier]: readonly [string, Barrier]): boolean =>
    isAskedFor(barrier),
  );
  if (served !== undefined) {
    barriers.delete(served[0]);
  }
}

export type { Barrier };
export { noteAsked, noteBarrier };
