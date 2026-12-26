import type { Fields } from "@seatd/workflow/reactions";
import type { Entry, Receipt } from "../../run/reactions.types.ts";
import type { SignalRule } from "./signal-rules.sqlite.ts";
import { project, type TapProfile } from "./tap-fields.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type Database = WorkflowStore["db"];
interface Slot {
  fields: string;
  disputed: number;
}
interface Subject {
  rule: string;
  operation: string;
  version: number;
  subject: string;
  units: string;
}
interface Recipient {
  id: string;
  actor: string;
  role: string;
  checkpoint: string;
}
type RecordValue =
  | { kind: "label"; label: string }
  | { kind: "exclusion"; reason: string }
  | { kind: "allocation"; label: string; value: number; recipient: Recipient };

interface Evidence {
  address: Subject;
  records: RecordValue[];
}

function slot(db: Database, receipt: Receipt, key: string, kind: string): Slot | null {
  const { run, operation, inputVersion } = receipt.request;
  return db
    .query<Slot, [string, string, number, string, string]>(
      "SELECT fields,disputed FROM tap_slots WHERE run=? AND key=? AND version=? AND operation=? AND kind=?",
    )
    .get(run, key, inputVersion, operation, kind);
}

function recipient(note: Slot, expected: NonNullable<SignalRule["decision"]>): Recipient | undefined {
  const { id, actor, role, checkpoint }: Fields = JSON.parse(note.fields);
  if (
    typeof id === "string" &&
    id.trim() !== "" &&
    typeof actor === "string" &&
    actor.trim() !== "" &&
    role === expected.role &&
    checkpoint === expected.checkpoint
  ) {
    return { id, actor, role, checkpoint };
  }
  return undefined;
}

function credit(
  db: Database,
  receipt: Receipt,
  context: { key: string; rule: SignalRule },
  mapping: SignalRule["values"][number],
): RecordValue | undefined {
  const { key, rule } = context;
  const { label, value } = mapping;
  if (!rule.decision || value === undefined) {
    return undefined;
  }
  const decision = slot(db, receipt, key, rule.decision.kind);
  if (!decision) {
    return { kind: "exclusion", reason: "missing-decision" };
  }
  if (decision.disputed !== 0) {
    return { kind: "exclusion", reason: "disputed" };
  }
  const target = recipient(decision, rule.decision);
  if (!target) {
    return { kind: "exclusion", reason: "ineligible-decision" };
  }
  return { kind: "allocation", label, value, recipient: target };
}

function address(receipt: Receipt, rule: SignalRule, key: string): Subject {
  const { operation, inputVersion } = receipt.request;
  let subject = key;
  if (rule.source === "receipt") {
    // Application identifiers are not themselves a granted receipt field.
    subject = Bun.CryptoHasher.hash("sha256", key, "hex");
  }
  return { rule: rule.id, operation, version: inputVersion, subject, units: rule.units };
}

function evidence(
  db: Database,
  grant: TapProfile,
  entry: Entry & { input: { kind: "receipt"; receipt: Receipt } },
  context: { key: string; rule: SignalRule },
): Evidence | undefined {
  const { key, rule } = context;
  const { receipt } = entry.input;
  const target = address(receipt, rule, key);
  let scalar: Fields[string] | undefined;
  if (rule.source === "receipt") {
    scalar = project(grant, entry)[rule.field];
  } else if (rule.kind !== undefined) {
    const report = slot(db, receipt, key, rule.kind);
    if (!report) {
      return undefined;
    }
    if (report.disputed !== 0) {
      return { address: target, records: [{ kind: "exclusion", reason: "disputed" }] };
    }
    const fields: Fields = JSON.parse(report.fields);
    const name = rule.field.slice("annotation.fields.".length);
    if (Object.hasOwn(fields, name)) {
      scalar = fields[name];
    }
  }
  const mapping = rule.values.find(({ when }) => when === scalar);
  if (!mapping) {
    let reason = "unmapped";
    if (scalar === undefined) {
      reason = "unsupported-evidence";
    }
    return { address: target, records: [{ kind: "exclusion", reason }] };
  }
  const records: RecordValue[] = [{ kind: "label", label: mapping.label }];
  const award = credit(db, receipt, context, mapping);
  if (award) {
    records.push(award);
  }
  return { address: target, records };
}

export type { Database, Evidence, RecordValue, Subject };
export { evidence };
