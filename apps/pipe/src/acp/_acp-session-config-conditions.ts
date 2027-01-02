import type { Trace } from "./_acp-model-trace.ts";
import { pickerRepliesOf } from "./_acp-session-config-ledger.ts";

/*
 * The conditions under which a known violation of the model picker's invariants is the known one, each read from a
 * run's trace for the one request the violation is about. The same violation about any other request still fails.
 */

/**
 * Request `id` was sent and answered before Desktop's first `initialize` and before any `agy` was started, as a launch
 * flag. One answered later, while an open was in flight or after one failed, is not.
 */
function isLaunchFlagAnswer(trace: Trace, id: string | undefined): boolean {
  return pickerRepliesOf(trace).some((reply) => reply.id === id && reply.isLaunchFlag && reply.isSuccess);
}

export { isLaunchFlagAnswer };
