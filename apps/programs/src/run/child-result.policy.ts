import type { Fields } from "@seatd/program/reactions";
import type { ChildResult } from "./child-result.types.ts";
import type { Cut } from "./reactions.types.ts";

/** The proof event, never the last cleanup receipt, supplies the public return value. */
function childResult(cut: Cut): ChildResult {
  const proof = cut.proofs?.[0]?.receipt;
  const reference = cut.proof ?? proof?.application;
  if ((cut.invalidated !== undefined && cut.invalidated !== "") || cut.terminalLabel === "cancelled") {
    return { status: "cancelled" };
  }
  if (cut.terminalLabel === "incomplete" || cut.terminalLabel === "not-ready") {
    return { status: "incomplete" };
  }
  const disposition = cut.pendingDisposition ?? cut.disposition;
  if (disposition === "failure") {
    return { status: "failure", ...(cut.returned !== undefined && { value: cut.returned }) };
  }
  if (
    reference === undefined ||
    reference === "" ||
    (disposition !== "success" && disposition !== "graduated")
  ) {
    return { status: "incomplete" };
  }
  let value = cut.returned;
  if (value === undefined) {
    value = proof?.fields;
  }
  return { status: "success", reference, ...(value !== undefined && { value }) };
}

function exportedFields(result: ChildResult): Fields {
  const { status, value, reference } = result;
  const fields: Record<string, Fields[string]> = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [name, field] of Object.entries(value)) {
      if (!Object.hasOwn(Object.prototype, name)) {
        fields[name] = field;
      }
    }
  }
  if (value !== undefined) {
    fields.result = value;
  }
  fields.status = status;
  fields.reason = status;
  if (reference !== undefined && reference !== "") {
    fields.ref = reference;
  }
  return fields;
}

export { childResult, exportedFields };
