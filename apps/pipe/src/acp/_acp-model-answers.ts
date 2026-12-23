import type { AgentVariant } from "./_acp-model-config.ts";
import type { PromptEnd } from "./_acp-session-model-ops.ts";
import type { AcpAnswer } from "./acp.types.ts";

/*
 * The answers the session model's `agy` gives, as themselves: how a turn ends, what a steer of each agent variant
 * answers, and the refusals a prompt meets while another is waiting or being cancelled. Kept apart from the launch
 * they are given from (`_acp-model-launch.ts`), which reads at the file length the rules allow.
 */

const ENDED: AcpAnswer = { kind: "ended" };
/** `agy` done with a prompt. Every finish recorded, agy 1.5.15's and 1.6.1's, says what the prompt used. */
const END_TURN: AcpAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
};
/** A finish that says nothing of usage, as agy 1.6.1 answers a SIGTERM before its stdout closes. */
const BARE_END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED_TURN: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const STEER_ANSWER: ReadonlyMap<AgentVariant, AcpAnswer> = new Map([
  ["steer_done", END_TURN],
  ["steer_cancelled", CANCELLED_TURN],
]);
const START_FAILURE = "agy could not be started";
const INTERNAL_ERROR = -32_603;
const PROMPT_ANSWERS: ReadonlyMap<PromptEnd, AcpAnswer> = new Map<PromptEnd, AcpAnswer>([
  ["end_turn", END_TURN],
  ["bare_end_turn", BARE_END_TURN],
  ["cancelled", CANCELLED_TURN],
  ["failed", { kind: "refused", code: INTERNAL_ERROR, message: "Internal error" }],
]);
const NOT_ADDED = "Can't add this prompt to session agy-sess-1: ";
const WAITING_REFUSAL: AcpAnswer = {
  kind: "refused",
  code: INTERNAL_ERROR,
  message: `${NOT_ADDED}the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`,
};
const STOPPING_REFUSAL: AcpAnswer = {
  kind: "refused",
  code: INTERNAL_ERROR,
  message: `${NOT_ADDED}the running prompt is being cancelled; wait for it to finish, then send this prompt again`,
};

export { END_TURN, ENDED, PROMPT_ANSWERS, START_FAILURE, STEER_ANSWER, STOPPING_REFUSAL, WAITING_REFUSAL };
