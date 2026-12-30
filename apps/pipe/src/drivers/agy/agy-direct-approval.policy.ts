import { elicitationPlanOf } from "../../acp/acp-elicitation.policy.ts";
import { canonicalJsonOf, recordField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Command, Observe, PromptReview } from "../../stream/operation.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

function questions(run:AgyHookRun){
  const call=run.call;
  return call?.name==="ask_question" ? elicitationPlanOf(call.id,call.input)?.batches : undefined;
}

// The individual call and any request to change future permissions are
// separate effects. Neither native approval channel writes host settings.
function permissionEdits(reply:Extract<Command,{kind:"decision"|"cancel"|"hostReply"}>,observe:Observe):void{
  if(reply.kind==="decision" && reply.updatedPermissions?.length){
    observe({kind:"callbackIssue",id:reply.id,reason:"updatedPermissions"});
  }
}
function reviewVerdict(body:JsonRecord,event:"UserPromptSubmit"|"PreToolUse",input?:JsonRecord):PromptReview|"updatedInput"{
  const meta=recordField(body,"hookSpecificOutput");
  if(body.continue===false || body.decision==="block" || meta?.permissionDecision==="deny")return "review_blocked";
  if(body.async===true)return "review_async";
  if((body.continue!==undefined && body.continue!==true) ||
      (body.async!==undefined && body.async!==false) ||
      (body.hookSpecificOutput!==undefined && !meta) ||
      (meta?.hookEventName!==undefined && meta.hookEventName!==event) ||
      (body.decision!==undefined && body.decision!=="approve") ||
      (meta?.permissionDecision!==undefined && !["allow","ask"].includes(String(meta.permissionDecision))))return "review_invalid";
  if(meta?.updatedInput!==undefined && (!input || canonicalJsonOf(meta.updatedInput)!==canonicalJsonOf(input)))return "updatedInput";
  return "approved";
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

export { permissionEdits, questions, reviewVerdict, rootQuestion };
