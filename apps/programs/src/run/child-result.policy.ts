import type { Fields } from "@seatd/program/reactions";
import type { ChildResult } from "./child-result.types.ts";
import type { Cut } from "./reactions.types.ts";

function isPlainFields(candidate: unknown): candidate is Fields {
  return typeof candidate === "object" && candidate !== null && !Array.isArray(candidate);
}

function copySafeFields(target: Record<string, Fields[string]>, source: Fields | undefined): void {
  if (source === undefined) {
    return;
  }
  for (const [name, field] of Object.entries(source)) {
    if (!Object.hasOwn(Object.prototype, name) && field !== undefined) {
      target[name] = field;
    }
  }
}

function buildSuccessfulChildResult(
  cut: Cut,
  reference: string,
  options: { readonly proofFields: Fields | undefined },
): ChildResult {
  const { proofFields } = options;
  let value = cut.returned;
  if (value === undefined) {
    value = proofFields;
  }
  const hasSeparateProofFields = cut.returned !== undefined && proofFields !== undefined;
  return {
    status: "success",
    reference,
    ...(value !== undefined && { value }),
    ...(cut.values !== undefined && { values: cut.values }),
    ...(hasSeparateProofFields && { proofFields }),
  };
}

/** The proof event, never the last cleanup receipt, supplies the public return value. */
function childResult(cut: Cut): ChildResult {
  const proof = cut.proofs?.[0]?.receipt;
  const reference = cut.proof ?? proof?.application;
  if (cut.invalidated !== undefined || cut.terminalLabel === "cancelled") {
    return { status: "cancelled" };
  }
  if (cut.terminalLabel === "incomplete" || cut.terminalLabel === "not-ready") {
    return { status: "incomplete" };
  }
  const disposition = cut.pendingDisposition ?? cut.disposition;
  if (disposition === "failure") {
    return {
      status: "failure",
      ...(cut.returned !== undefined && { value: cut.returned }),
      ...(cut.values !== undefined && { values: cut.values }),
    };
  }
  if (reference === undefined || (disposition !== "success" && disposition !== "graduated")) {
    return { status: "incomplete" };
  }
  return buildSuccessfulChildResult(cut, reference, { proofFields: proof?.fields });
}

function buildSuccessBaseline(result: ChildResult): Record<string, Fields[string]> {
  const { status, value, values, reference } = result;
  let serializedValues: Fields = {};
  if (values !== undefined) {
    serializedValues = values;
  } else if (isPlainFields(value)) {
    serializedValues = value;
  }
  return {
    batchStatus: "single",
    expected: 1,
    success: 1,
    loss: 0,
    graded: 1,
    skipped: 0,
    invalid: 0,
    replacements: 0,
    winningSlots: [],
    slotResults: [],
    resultsJson: JSON.stringify(value ?? values ?? null),
    valuesJson: JSON.stringify(serializedValues),
    status,
    reason: status,
    ...(reference !== undefined && { ref: reference }),
  };
}

function applyValuePayload(target: Record<string, Fields[string]>, value: Fields[string] | undefined): void {
  if (isPlainFields(value)) {
    copySafeFields(target, value);
    if (!Object.hasOwn(value, "result")) {
      target.result = value;
    }
  } else if (value !== undefined) {
    target.result = value;
  }
}

function exportedFields(result: ChildResult): Fields {
  const { status, value, values, proofFields, reference } = result;
  if (status === "success") {
    const fields = buildSuccessBaseline(result);
    if (values !== undefined) {
      fields.state = values;
      copySafeFields(fields, values);
    }
    copySafeFields(fields, proofFields);
    applyValuePayload(fields, value);
    return fields;
  }
  const fields: Record<string, Fields[string]> = {};
  if (values !== undefined) {
    fields.state = values;
    copySafeFields(fields, values);
  }
  applyValuePayload(fields, value);
  fields.status = status;
  fields.reason = status;
  if (reference !== undefined) {
    fields.ref = reference;
  }
  return fields;
}

export { childResult, exportedFields };
