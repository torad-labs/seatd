import { matchesShape } from "@seatd/workflow/schema-match";
import type { Admission, Cut, Receipt } from "./reactions.types.ts";

function validateContractPayload(admission: Admission, event: string, payload: unknown): void {
  const { contract } = admission.plan.objective;
  if (!contract) {
    return;
  }
  const registry = { ...contract.schemas, ...admission.plan.schemas };
  const shape = contract.emits?.[event] ?? contract.awakeables?.[event];
  if (shape !== undefined) {
    if (!matchesShape(shape, payload, registry)) {
      throw new Error(`Invalid payload for event ${event}`);
    }
    return;
  }
  for (const effect of Object.values(contract.effects)) {
    const outcomeShape = effect.outcomes[event];
    if (outcomeShape !== undefined) {
      if (!matchesShape(outcomeShape, payload, registry)) {
        throw new Error(`Invalid payload for event ${event}`);
      }
      return;
    }
  }
}

function verifyOutcome(admission: Admission, before: Cut, receipt: Receipt): void {
  const { contract } = admission.plan.objective;
  if (!contract || before.finish !== undefined) {
    if (
      receipt.fields !== undefined ||
      !(receipt.outcome === "check.passed" || receipt.outcome === "check.failed")
    ) {
      throw new Error("Conflicting application evidence");
    }
    return;
  }
  const outcomes = contract.effects[receipt.request.action]?.outcomes;
  if (receipt.request.attachment && receipt.outcome === Object.keys(outcomes ?? {})[0]) {
    const proof = receipt.attachment;
    if (
      proof?.isSettled !== true ||
      proof.status !== "success" ||
      proof.reference === undefined ||
      proof.reference === "" ||
      !proof.digest ||
      proof.epoch !== 1 ||
      proof.child !== receipt.application ||
      (receipt.fields?.child !== undefined && receipt.fields.child !== proof.child)
    ) {
      throw new Error("Expected the settled child and proof for this attachment");
    }
  }
  const schema = outcomes?.[receipt.outcome];
  const registry = { ...contract.schemas, ...admission.plan.schemas };
  if (
    !(schema && Object.hasOwn(outcomes, receipt.outcome) && matchesShape(schema, receipt.fields, registry))
  ) {
    throw new Error(`Unexpected outcome for ${receipt.request.action}`);
  }
}

export { validateContractPayload, verifyOutcome };
