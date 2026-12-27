import type { JsonValue } from "./json-value.types.ts";
import type { WireFailure } from "./protocol-result.ts";

/**
 * What a verb's handler answers: a `reply` is the verb's wire result, which the connection wraps in
 * `ok: true`, and a `refused` is answered `ok: false` with its code and reason (docs/agent-integration.md
 * section 2). A daemon's own answers may add kinds of their own, such as the streams it opens.
 */
export type VerbReply =
  | { readonly kind: "reply"; readonly result: JsonValue }
  | { readonly kind: "refused"; readonly failure: WireFailure };
