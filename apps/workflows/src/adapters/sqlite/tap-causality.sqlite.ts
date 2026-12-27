import type { Admission, Entry } from "../../run/reactions.types.ts";
import { type Decision, issuer, resolvePath } from "./causal.sqlite.ts";
import { project, select, type TapProfile } from "./tap-fields.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

interface Projection {
  fields: ReturnType<typeof project>;
  causality?: (Decision & { path: "subject" | "contributor" })[];
}

function textField(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

function projection(db: WorkflowStore["db"], run: string, grant: TapProfile): (entry: Entry) => Projection {
  if (!grant.fields.includes("operation.decision")) {
    return (entry: Entry): Projection => ({ fields: project(grant, entry) });
  }
  const row = db
    .query<{ admission: string }, [string]>("SELECT admission FROM reaction_runs WHERE run=?")
    .get(run);
  if (!row) {
    throw new Error("Missing observation admission");
  }
  const admission: Admission = JSON.parse(row.admission);
  return (entry: Entry): Projection => {
    const { input, cut } = entry;
    if (input.kind !== "receipt") {
      return { fields: select(grant, { "input.kind": input.kind }) };
    }
    const { fields, request, outcome } = input.receipt;
    const split = fields?.split;
    if (!fields || (split !== "train" && split !== "training") || cut.event !== outcome) {
      return { fields: select(grant, { "input.kind": "restricted" }) };
    }
    const owner = issuer(admission, request.action);
    if (grant.channels && !grant.channels.some(
      (item) => item.issuer === owner && item.event === outcome && item.suite === fields.suite,
    )) {
      return { fields: select(grant, { "input.kind": "restricted" }) };
    }
    const path = resolvePath(db, run, entry);
    const { subject, suite, code } = fields;
    return {
      fields: select(grant, {
        ...project(grant, entry),
        operation: path?.operation ?? request.operation,
        issuer: owner,
        version: request.inputVersion,
        subject: textField(subject),
        suite: textField(suite),
        code: textField(code),
        split,
      }),
      causality: path?.decisions.map((item, index): Decision & { path: "subject" | "contributor" } => ({
        ...item,
        path: index === 0 ? "subject" : "contributor",
      })) ?? [],
    };
  };
}

export { projection };
