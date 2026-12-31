import { isPromptActionFor } from "./agent-turn-payload.policy.ts";
import { validateFindings } from "./assessment.policy.ts";
import { resolveCapabilityAction } from "./cluster-order.policy.ts";
import { verifyOutcome } from "./contract-evidence.policy.ts";
import { matchesReceipt } from "./proposal-issue.policy.ts";
import type { Admission, Entry, Receipt } from "./reactions.types.ts";
import { digest } from "./values.policy.ts";

function endpointOfRequest(admission: Admission, actionName: string): Admission["plan"]["endpoint"] {
  const routed = resolveCapabilityAction(admission.plan.caps ?? [], actionName);
  if (
    routed !== undefined &&
    routed.capability.kind !== "service" &&
    routed.capability.kind !== "daemon-stream"
  ) {
    return routed.capability.endpoint;
  }
  return admission.plan.endpoint;
}

function verifyLateReceipt(
  admission: Admission,
  prior: Entry | undefined,
  receipt: Receipt,
  turnThrough = 0,
): void {
  if (prior?.input.kind !== "dispatch" || !matchesReceipt(prior.cut.request, receipt)) {
    throw new Error("Late receipt has no matching dispatch");
  }
  validateFindings(admission, prior.cut, receipt);
  // The agent protocol records cancellation, not a controller outcome.
  // It may be archived against a displaced prompt, never used as a proof.
  if (
    receipt.outcome === "check.unknown" &&
    receipt.fields?.turnOutcome === "cancelled" &&
    typeof receipt.fields.turnId === "string" &&
    receipt.fields.turnId.length > 0 &&
    isPromptActionFor(receipt.request.action, endpointOfRequest(admission, receipt.request.action))
  ) {
    const member = resolveCapabilityAction(admission.plan.caps ?? [], receipt.request.action)?.capability;
    const { turn } = prior.input;
    if (
      typeof turn === "string" &&
      (member?.kind === "pipe-tool" || member?.kind === "pipe-agent" || admission.plan.endpoint) &&
      receipt.fields.turnProof === digest([turn, receipt.application, receipt.fields.turnId])
    ) {
      return;
    }
    // Dispatches recorded before catalog pins existed only supported explicit agents.
    if (
      turn === undefined &&
      prior.seq <= turnThrough &&
      (member?.kind === "pipe-agent" || admission.plan.endpoint?.template.io === "agent")
    ) {
      return;
    }
  }
  verifyOutcome(admission, prior.cut, receipt);
}

export { verifyLateReceipt };
