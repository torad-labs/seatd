import type { AgentAnswer } from "./acp.types.ts";

/* The answers the session model's `agy` gives, as themselves: how a turn ends, and why `agy` does not start. */

/** How `agy` can end its turn: done, stopped, or failed. */
const PROMPT_ENDS = ["end_turn", "cancelled", "failed"] as const;
type PromptEnd = (typeof PROMPT_ENDS)[number];

const ENDED: AgentAnswer = { kind: "ended" };
const END_TURN: AgentAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
};
const CANCELLED_TURN: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const START_FAILURE = "agy could not be started";
/** Why `agy` takes no change of model or effort while its background work runs. */
const BUSY_REFUSAL = "agy has work running in the background";
const PROMPT_ANSWERS: ReadonlyMap<PromptEnd, AgentAnswer> = new Map<PromptEnd, AgentAnswer>([
  ["end_turn", END_TURN],
  ["cancelled", CANCELLED_TURN],
  ["failed", { kind: "refused", message: "Internal error" }],
]);

export type { PromptEnd };
export { BUSY_REFUSAL, END_TURN, ENDED, PROMPT_ANSWERS, PROMPT_ENDS, START_FAILURE };
