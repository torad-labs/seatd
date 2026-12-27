import type { WireFailure } from "@seatd/protocol/protocol-result";

/**
 * Why the daemon answered a waiting verb itself, rather than with the verb's own answer
 * (docs/agent-integration.md, Waiting verbs):
 *
 * - `quiesced`: the quiesce cut it short, so the drain does not wait out its deadline;
 * - `unanswered`: its extension did not answer by its deadline and the grace after it;
 * - `dropped`: its connection dropped. Nothing is sent, as nothing can be, but the dispatch still settles.
 */
export type WaitCutShort = "quiesced" | "unanswered" | "dropped";

/** The refusal a waiting verb cut short is answered with. The port's text, as in `wire-errors.policy.ts`. */
export function waitCutShortFailure(verb: string, why: WaitCutShort): WireFailure {
  const reasons: Readonly<Record<WaitCutShort, string>> = {
    quiesced: `server is quiescing — ${verb} stopped waiting`,
    unanswered: `${verb} did not answer by its deadline`,
    dropped: `${verb} stopped waiting: its connection dropped`,
  };
  return { code: "BACKEND_DENIED", reason: reasons[why] };
}
