import { handlerOf } from "#kernel/verb-handler.ts";
import type { DispatchOutcome } from "./dispatch-outcome.types.ts";
import type { CoreVerbHandlers, FeatureServices } from "./feature-ports.port.ts";
import {
  runAttach,
  runResize,
  runSubscribe,
  runSubscribeEvents,
  runWatch,
  runWatchResize,
} from "./viewport-verbs.service.ts";
import { quiesceGateFailure } from "./wire-errors.policy.ts";

/**
 * The quiesce verb is answered by `execute` before any handler runs, because it is the one verb
 * the in-flight count leaves out. A call that reaches this handler anyway is refused as the gate
 * refuses every other verb while quiesced.
 */
function refuseQuiesce(): Promise<DispatchOutcome> {
  return Promise.resolve({ kind: "refused", failure: quiesceGateFailure() });
}

/** The verbs the server serves itself: the streams and the viewport it opens on a connection, and quiesce. */
type ServerVerbs = Pick<
  CoreVerbHandlers,
  "resize" | "attach" | "subscribe" | "subscribeEvents" | "quiesce" | "watch" | "watchResize"
>;

/**
 * The server's own block. Its verbs answer with what only a connection can do: open a stream, resize a
 * viewport, quiesce the daemon (04-dependency-injection.md, Blocks).
 */
export function serverVerbs(services: FeatureServices): ServerVerbs {
  return {
    resize: handlerOf(services, { run: runResize }),
    attach: handlerOf(services, { run: runAttach }),
    watch: handlerOf(services, { run: runWatch }),
    watchResize: handlerOf(services, { run: runWatchResize }),
    subscribe: handlerOf(services, { run: runSubscribe }),
    subscribeEvents: handlerOf(services, { run: runSubscribeEvents }),
    quiesce: handlerOf(services, { run: refuseQuiesce }),
  };
}
