import { elicitationPlanOf } from "../../acp/acp-elicitation.policy.ts";
import { recordField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

function singleQuestion(
  run: AgyHookRun,
): NonNullable<ReturnType<typeof elicitationPlanOf>>["batches"][number] | undefined {
  if (run.call?.name !== "ask_question") {
    return undefined;
  }
  const plan = elicitationPlanOf(run.call.id, run.call.input);
  if (plan?.batches.length === 1) {
    return plan.batches[0];
  }
  return undefined;
}

function permitsReview(body: JsonRecord): boolean {
  const details = recordField(body, "hookSpecificOutput");
  if (
    body.continue === false ||
    body.decision === "block" ||
    body.async === true ||
    details?.updatedInput !== undefined ||
    details?.permissionDecision === "deny" ||
    (details?.hookEventName !== undefined && details.hookEventName !== "PreToolUse")
  ) {
    return false;
  }
  return true;
}

interface Address {
  readonly run: AgyHookRun;
  readonly hasReview: boolean;
}
function rootQuestion(replies: ReadonlyMap<string, Address>): [string, Address] | undefined {
  const waiting = [...replies].filter(
    ([, address]) =>
      address.run.root === address.run.conversation &&
      !address.hasReview &&
      address.run.call?.name === "ask_question",
  );
  const [first] = waiting;
  if (first === undefined || waiting.length !== 1) {
    return undefined;
  }
  return first;
}

export { permitsReview, rootQuestion, singleQuestion };
