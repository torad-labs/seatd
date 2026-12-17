import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import { type UnservedRequest, unservedAnswerOf } from "./acp-request-decisions.policy.ts";

/*
 * The answers a `seatd-pipe --acp` session gives at once from its decision table (`acp-request-decisions.policy.ts`):
 * a request `agy` offers no way to do is refused as Claude Code refuses one it does not serve, `unsupported_request`
 * with the reason; one with nothing to do on `agy` is answered done; and a line naming no request Desktop sends is
 * refused as the broken input it is.
 */

const UNSUPPORTED_CODE = "unsupported_request";

/** A refusal as Claude Code gives one for a request it does not serve: `unsupported_request`, saying why. */
function unsupportedReplyOf(requestId: string, error: string): JsonRecord {
  return {
    type: "control_response",
    response: {
      subtype: "error",
      error,
      ...wireObject([
        ["request_id", requestId],
        ["error_code", UNSUPPORTED_CODE],
      ]),
    },
  };
}

/** The answer to a request the table answers at once without serving it: refused with its reason, or done. */
function unservedReplyOf(requestId: string, name: UnservedRequest): JsonRecord {
  const answer = unservedAnswerOf(name);
  if (answer.kind === "nothing-to-do") {
    return controlOk(requestId);
  }
  return unsupportedReplyOf(requestId, `${name} is not offered on agy: ${answer.reason}`);
}

/** The refusal of a control request whose subtype names no request Desktop sends: a broken line. */
function brokenLineReplyOf(requestId: string, subtype: string | undefined): JsonRecord {
  const named = JSON.stringify(subtype ?? null);
  return controlError(
    requestId,
    `control_request ${named} names no request Claude Desktop sends: a broken line`,
  );
}

export { brokenLineReplyOf, UNSUPPORTED_CODE, unservedReplyOf, unsupportedReplyOf };
