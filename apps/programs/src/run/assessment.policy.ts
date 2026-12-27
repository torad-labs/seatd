import type { Admission, Cut, Receipt } from "./reactions.types.ts";

function validateFindings(admission: Admission, before: Cut, receipt: Receipt): void {
  const { criterion } = admission.plan.objective;
  const { findings } = receipt;
  if (!criterion || before.finish !== undefined || receipt.outcome !== "check.passed") {
    if (findings !== undefined) {
      throw new Error("Unexpected findings");
    }
    return;
  }
  if (
    !findings ||
    Array.isArray(findings) ||
    Object.keys(findings).length !== criterion.fields.length ||
    !criterion.fields.every((key) => Object.hasOwn(findings, key) && typeof findings[key] === "boolean")
  ) {
    throw new Error("Incomplete assessment");
  }
}

export { validateFindings };
