import type { Endpoint, Fields } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Admission, Entry } from "../../run/reactions.types.ts";
import { issuer, resolvePath, verdictOrigin } from "./causal.sqlite.ts";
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

interface Comparison {
  run: string;
  admission: Admission;
  owner: string;
  origin: string;
  isRestricted: boolean;
}

// Late receipts were verified against their dispatch before journal commit.
// They can withdraw an earlier label, never teach or change the terminal cut.
function observationEntry(entry: Entry): Entry {
  if (entry.input.kind !== "lateReceipt") {
    return entry;
  }
  const { receipt } = entry.input;
  return {
    ...entry,
    input: { kind: "receipt", receipt: { ...receipt, assisted: true } },
    cut: { ...entry.cut, event: receipt.outcome },
  };
}

function comparableCode(
  db: WorkflowStore["db"],
  context: Comparison,
  suite: Fields[string] | undefined,
  wire: string,
): string | undefined {
  const { run, admission, owner, origin, isRestricted } = context;
  const prior = observationEntry(JSON.parse(wire));
  if (prior.input.kind !== "receipt") {
    return;
  }
  const other = prior.input.receipt;
  if (
    typeof other.fields?.code !== "string" ||
    other.fields.suite !== suite ||
    issuer(admission, other.request.action) !== owner ||
    verdictOrigin(db, run, prior) !== origin
  ) {
    return;
  }
  const path = resolvePath(db, run, prior);
  if (path && "restriction" in path !== isRestricted) {
    return other.fields.code;
  }
}

// Compare only earlier committed receipts. The later cursor carries the
// dispute in either order; replay never changes an earlier projection.
function disputes(db: WorkflowStore["db"], entry: Entry, context: Comparison): string[] {
  if (entry.input.kind !== "receipt") {
    return [];
  }
  const { run, admission, owner } = context;
  const { fields, request, outcome } = entry.input.receipt;
  if (typeof fields?.subject !== "string" || typeof fields.code !== "string") {
    return [];
  }
  const rules = declarations(admission, owner).filter(
    (rule) => rule.on === outcome && rule.issuer === owner && rule.suite === fields.suite,
  );
  const labels = new Set<string>();
  const rows = db
    .query<{ entry: string }, [string, string, number, number, string]>(
      `SELECT entry FROM reaction_entries WHERE run=? AND json_extract(entry,'$.input.kind') IN ('receipt','lateReceipt')
       AND json_extract(entry,'$.input.receipt.fields.subject')=?
       AND json_extract(entry,'$.input.receipt.request.inputVersion')=? AND seq<?
       AND json_extract(entry,'$.input.receipt.outcome')=?
       AND (json_extract(entry,'$.input.kind')='lateReceipt'
         OR json_extract(entry,'$.cut.event')=json_extract(entry,'$.input.receipt.outcome'))`,
    )
    .all(run, fields.subject, request.inputVersion, entry.seq, outcome);
  for (const row of rows) {
    const code = comparableCode(db, context, fields.suite, row.entry);
    if (code !== undefined) {
      for (const label of affectedLabels(rules, fields.code, { code })) {
        labels.add(label);
      }
    }
  }
  return [...labels];
}

export { contradiction, disputes, observationEntry };
