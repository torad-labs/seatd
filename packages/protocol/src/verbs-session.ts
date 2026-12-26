import { CAPABILITY } from "./capabilities.ts";
import { argumentsOf } from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { type IdentifyResult, readIdentifyResult } from "./verb-results-session.ts";
import type { VerbSpec } from "./verb-spec.ts";

/** The one verb whose wire name is snake_case (legacy `attach_token_mint`). Kept as a value so
 *  the verb maps can key on it without a snake_case member name. */
export const ATTACH_TOKEN_MINT = "attach_token_mint" as const;

/** The token `identify` asks about (17-evaluation-layer.md section 3). */
export interface IdentifyArguments {
  readonly token: string;
}

/** The token is any string, an empty one included: only a live seat's token answers. */
export function parseIdentify(args: JsonObject | undefined): ParseResult<IdentifyArguments> {
  const { token } = argumentsOf(args);
  if (typeof token !== "string") {
    return malformed("identify requires a token string");
  }
  return ok({ token });
}

/** Behind `token-identify`: which seat a token names. Any principal but an attach one may ask. */
export const IDENTIFY_VERB: VerbSpec<IdentifyArguments, IdentifyResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["granted", "host"],
  },
  waits: false,
  targetArgument: undefined,
  capability: CAPABILITY.tokenIdentify,
  parseArguments: parseIdentify,
  readResult: readIdentifyResult,
};
