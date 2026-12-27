import type { CheckObjective } from "./program.types.ts";
import { matchesShape } from "./schema-match.policy.ts";

const refusalCases = [
  { status: "refused", reason: "forbidden" },
  { status: "failure", reason: "failure" },
  { status: "cancelled", reason: "cancelled" },
  { status: "incomplete", reason: "incomplete" },
];

function checkAttachmentOutcomes(parent: CheckObjective, id: string): void {
  const effect = parent.contract?.effects[id];
  if (!effect || Object.keys(effect.outcomes).length !== 2) {
    throw new Error(`${id}: expected attachment success and refusal outcomes`);
  }
  const [, refusal] = Object.keys(effect.outcomes);
  const message = `${id}: unsupported attachment refusal payload`;
  if (refusal === undefined || refusal === "") {
    throw new Error(message);
  }
  const shape = effect.outcomes[refusal];
  if (!shape || (Object.hasOwn(shape, "reason") && shape.reason !== "string")) {
    throw new Error(message);
  }
  for (const available of refusalCases) {
    const payload = Object.fromEntries(
      Object.entries(available).filter(([key]) => Object.hasOwn(shape, key)),
    );
    if (!matchesShape(shape, payload, parent.contract?.schemas)) {
      throw new Error(message);
    }
  }
}

export { checkAttachmentOutcomes };
