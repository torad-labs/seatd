import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgyHookEvent } from "./agy-pipe.types.ts";

/* What `agy` is answered at its hooks, as it takes it (agy 1.6.2). */

/** Why a call of a turn the person stopped does not run. */
const STOPPED = "The user stopped this turn.";
/** At its `Stop` hook: it goes on with what came. */
const GOES_ON: JsonRecord = { decision: "continue", reason: "The user sent a new message." };
/** At its `Stop` hook: it ends as it was about to. */
const LETS_END: JsonRecord = { decision: "" };
const ENDS_TURN: JsonRecord = { terminationBehavior: "terminate" };

/** What a hook of a turn that is being stopped is answered. */
function stoppedAnswerOf(event: AgyHookEvent): JsonRecord {
  if (event === "PreToolUse") {
    return { decision: "deny", reason: STOPPED };
  }
  if (event === "Stop") {
    return LETS_END;
  }
  return ENDS_TURN;
}

export { GOES_ON, LETS_END, STOPPED, stoppedAnswerOf };
