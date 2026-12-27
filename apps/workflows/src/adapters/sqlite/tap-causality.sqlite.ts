import type { Admission, Entry } from "../../run/reactions.types.ts";
import { issuer, resolvePath } from "./causal.sqlite.ts";
import { project, select, type TapProfile } from "./tap-fields.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

function projection(db: WorkflowStore["db"], run: string, grant: TapProfile) {
  if (!grant.fields.includes("operation.decision")) {
    return (entry: Entry) => ({ fields: project(grant, entry) });
  }
  const row = db.query<{ admission: string }, [string]>("SELECT admission FROM reaction_runs WHERE run=?").get(run);
  if (!row) throw new Error("Missing observation admission");
  const admission: Admission = JSON.parse(row.admission);
  return (entry: Entry) => {
    const { input, cut } = entry;
    if (input.kind !== "receipt") return { fields: select(grant, { "input.kind": input.kind }) };
    const { fields, request, outcome } = input.receipt;
    const split = fields?.split;
    if (!fields || (split !== "train" && split !== "training") || cut.event !== outcome) {
      return { fields: select(grant, { "input.kind": "restricted" }) };
    }
    const path = resolvePath(db, run, entry);
    const { subject, suite, code } = fields;
    return {
      fields: select(grant, {
        ...project(grant, entry),
        operation: path?.operation ?? request.operation,
        issuer: issuer(admission, request.action),
        version: request.inputVersion,
        subject: typeof subject === "string" ? subject : undefined,
        suite: typeof suite === "string" ? suite : undefined,
        code: typeof code === "string" ? code : undefined,
        split,
      }),
      causality: path?.decisions ?? [],
    };
  };
}

export { projection };
