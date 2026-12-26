import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { type UnservedRequest, unservedAnswerOf } from "./acp-request-decisions.policy.ts";

/*
 * The answers a `seatd-pipe --agy` session gives at once from its decision table (`acp-request-decisions.policy.ts`):
 * a request `agy` offers no way to do is refused as Claude Code refuses one it does not serve, `unsupported_request`
 * with the reason; one with nothing to do on `agy` is answered done; and a line naming no request Desktop sends is
 * refused as the broken input it is.
 */

const UNSUPPORTED_CODE = "unsupported_request";
/** The field of an error answer that says the write it answers was taken, though not all of it is in force. */
const FOLDERS_APPLIED = "folders_applied";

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

/**
 * The answer to a permissions write whose folders are in force and whose rules are not: an error to Desktop, which takes
 * a success as its rules holding, and a write taken to the launcher, which keeps it whole for the next program
 * (`pipe-open-turn.policy.ts`).
 */
function foldersAppliedReplyOf(requestId: string, error: string): JsonRecord {
  const reply = unsupportedReplyOf(requestId, error);
  return { ...reply, response: { ...recordField(reply, "response"), [FOLDERS_APPLIED]: true } };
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

export {
  brokenLineReplyOf,
  FOLDERS_APPLIED,
  foldersAppliedReplyOf,
  UNSUPPORTED_CODE,
  unservedReplyOf,
  unsupportedReplyOf,
};
