import type { AgentVariant } from "./_acp-model-config.ts";
import type { AcpAnswer } from "./acp.types.ts";

/*
 * The answers the session model's `agy` gives, as themselves: how a turn ends, what a steer of each agent variant
 * answers, and the refusals a prompt meets while another is waiting or being cancelled. Kept apart from the launch
 * they are given from (`_acp-model-launch.ts`), which reads at the file length the rules allow.
 */

const ENDED: AcpAnswer = { kind: "ended" };
const END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED_TURN: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const STEER_ANSWER: ReadonlyMap<AgentVariant, AcpAnswer> = new Map([
  ["steer_done", END_TURN],
  ["steer_cancelled", CANCELLED_TURN],
]);
const START_FAILURE = "agy could not be started";
const INTERNAL_ERROR = -32_603;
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

export { CANCELLED_TURN, END_TURN, ENDED, START_FAILURE, STEER_ANSWER, STOPPING_REFUSAL, WAITING_REFUSAL };
