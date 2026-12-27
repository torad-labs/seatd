import type { Endpoint } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Admission, Entry } from "../../run/reactions.types.ts";
import { issuer } from "./causal.sqlite.ts";
import { training } from "./tap-fields.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type BindingRule = NonNullable<Endpoint["signals"]>[number];
type Address = [string, string, number, string, string];

function declarations(admission: Admission, owner: string): readonly BindingRule[] {
  const { endpoint, caps } = admission.plan;
  if (endpoint?.template.id === owner) {
    return endpoint.signals ?? [];
  }
  const cap = caps?.find((candidate) => candidate.id === owner);
  if (!cap || cap.kind === "daemon-stream") {
    return [];
  }
  return cap.endpoint?.signals ?? [];
}

// Compare normalized values on the approved channel. A host note about a
// different subject, suite, version or event never enters this projection.
function contradiction(db: WorkflowStore["db"], address: Address, wire: string): string[] | undefined {
  const [run, key, version, operation, kind] = address;
  const row = db
    .query<{ entry: string; admission: string }, [string, string]>(
      `SELECT entry,admission FROM reaction_entries JOIN reaction_runs USING(run)
     WHERE run=? AND json_extract(entry,'$.input.receipt.request.operation')=?
     AND json_extract(entry,'$.input.kind')='receipt'`,
    )
    .get(run, operation);
  if (!row) {
    return;
  }
  const entry: Entry = JSON.parse(row.entry);
  if (entry.input.kind !== "receipt") {
    return;
  }
  const { request, outcome, fields } = entry.input.receipt;
  if (
    !(fields && training(fields)) ||
    fields.subject !== key ||
    request.inputVersion !== version ||
    entry.cut.event !== outcome ||
    outcome !== kind
  ) {
    return;
  }
  const admission: Admission = JSON.parse(row.admission);
  const owner = issuer(admission, request.action);
  if (owner === undefined) {
    return;
  }
  const profiles = declarations(admission, owner).filter(
    (rule) => rule.on === kind && rule.suite === fields.suite,
  );
  if (profiles.length === 0) {
    return;
  }
  const note: JsonObject = JSON.parse(wire);
  const original = fields.code;
  if (
    typeof original !== "string" ||
    (note.suite !== undefined && note.suite !== fields.suite) ||
    (note.issuer !== undefined && note.issuer !== owner) ||
    (note.split !== undefined && note.split !== fields.split)
  ) {
    return [];
  }
  return affectedLabels(profiles, original, note);
}

function affectedLabels(profiles: readonly BindingRule[], original: string, note: JsonObject): string[] {
  const { code } = note;
  return profiles
    .filter(
      ({ translate }) =>
        Object.hasOwn(translate, original) &&
        ((code === undefined && note.consistent === false) ||
          (typeof code === "string" &&
            Object.hasOwn(translate, code) &&
            translate[code] !== translate[original])),
    )
    .map(({ label }) => label);
}

export { contradiction };
