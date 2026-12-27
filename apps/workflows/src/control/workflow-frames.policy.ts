import { MAX_WORKFLOW_PLAN_BYTES as MAX_PLAN_BYTES } from "@seatd/client/workflow-frames";
import type { ReactionPlan } from "@seatd/program/reactions";

/** Whoever hands out a plan or starts one asks this, so that no plan passes the one and is refused by the other. */
function requireFit(plan: ReactionPlan): void {
  const bytes = new TextEncoder().encode(JSON.stringify(plan)).byteLength;
  if (bytes > MAX_PLAN_BYTES) {
    throw new Error(`the plan is ${bytes} bytes, and a run takes at most ${MAX_PLAN_BYTES}`);
  }
}

/** Rejects shared service capabilities without a bound endpoint before live admission reserves sibling resources. */
function requireBoundServices(plan: ReactionPlan): void {
  for (const cap of plan.caps ?? []) {
    if (cap.kind === "service" && cap.endpoint === undefined) {
      throw new Error(`Shared service ${cap.id} requires a bound endpoint before live admission`);
    }
  }
}

export {MAX_PLAN_BYTES, requireBoundServices, requireFit};
export {MAX_WORKFLOW_REQUEST_BYTES as MAX_REQUEST_BYTES,WorkflowMessageReader as MessageReader,encodeWorkflowMessage as messageFrames} from "@seatd/client/workflow-frames";
