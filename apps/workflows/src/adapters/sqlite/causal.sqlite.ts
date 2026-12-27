import { resolveCapabilityAction } from "../../run/cluster-order.policy.ts";
import type { Admission, Cut, Entry } from "../../run/reactions.types.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type Database = WorkflowStore["db"];
interface Decision {
  id: string;
  actor: string;
  role: string;
  checkpoint: string;
}

const causalSchema = `
  CREATE TABLE IF NOT EXISTS reaction_origins(
    run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    operation TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL,
    actor TEXT NOT NULL, role TEXT NOT NULL, checkpoint TEXT NOT NULL,
    PRIMARY KEY(run,operation));
  CREATE INDEX IF NOT EXISTS reaction_subjects ON reaction_entries(
    run,json_extract(entry,'$.input.receipt.fields.subject'),
    json_extract(entry,'$.input.receipt.request.inputVersion'),seq)
    WHERE json_extract(entry,'$.input.kind')='receipt';`;

// Capture the menu consumed by this transition, never the last selection left in the snapshot.
function recordOrigin(db: Database, run: string, before: Cut, entry: Entry): void {
  const { cut, input, seq } = entry;
  if (cut.phase !== "committed" || !cut.request || cut.cause !== seq) {
    return;
  }
  let menu = cut.choice;
  let actor = "rule";
  if (input.kind === "select") {
    menu = before.choice;
    ({ actor } = input);
  }
  if (!menu || (input.kind !== "select" && (menu.revision !== seq || !cut.selection))) {
    return;
  }
  db.run("INSERT INTO reaction_origins VALUES (?,?,?,?,?,?,?)", [
    run,
    cut.request.operation,
    seq,
    `${menu.decision}:${menu.revision}`,
    actor,
    menu.role,
    menu.checkpoint,
  ]);
}

function issuer(admission: Admission, action: string): string | undefined {
  const resolved = resolveCapabilityAction(admission.plan.caps ?? [], action);
  return resolved?.capability.id ?? admission.plan.endpoint?.template.id;
}

interface Path {
  operation: string;
  decisions: Decision[];
}

// A checker can attest an earlier subject only when the dispatched request named
// that same immutable subject. Never join by event proximity or current state.
function resolvePath(db: Database, run: string, entry: Entry): Path | undefined {
  if (entry.input.kind !== "receipt") {
    return;
  }
  const { request, fields } = entry.input.receipt;
  const { operation, inputVersion } = request;
  const direct = db
    .query<Decision, [string, string]>(
      "SELECT id,actor,role,checkpoint FROM reaction_origins WHERE run=? AND operation=?",
    )
    .get(run, operation);
  if (direct) {
    return { operation, decisions: [direct] };
  }
  const subject = fields?.subject;
  if (typeof subject !== "string" || subject.length === 0) {
    return;
  }
  const body: { arguments?: Record<string, unknown> } = JSON.parse(request.payload);
  if (body.arguments?.subject !== subject) {
    return;
  }
  const refs = [subject];
  if (fields?.contributor !== undefined) {
    if (typeof fields.contributor !== "string" || body.arguments.contributor !== fields.contributor) {
      return;
    }
    refs.push(fields.contributor);
  }
  const lookup = db.query<Decision & { operation: string }, [string, string, number, number]>(
    `SELECT o.id,o.actor,o.role,o.checkpoint,o.operation FROM reaction_entries e
      JOIN reaction_origins o ON o.run=e.run AND o.operation=json_extract(e.entry,'$.input.receipt.request.operation')
      WHERE e.run=? AND json_extract(e.entry,'$.input.kind')='receipt'
      AND json_extract(e.entry,'$.input.receipt.fields.subject')=?
      AND json_extract(e.entry,'$.input.receipt.request.inputVersion')=? AND e.seq<?
      AND json_extract(e.entry,'$.input.receipt.fields.split') IN ('train','training')
      AND json_extract(e.entry,'$.cut.event')=json_extract(e.entry,'$.input.receipt.outcome')
      LIMIT 2`,
  );
  const decisions: Decision[] = [];
  let origin = operation;
  for (const ref of new Set(refs)) {
    const rows = lookup.all(run, ref, inputVersion, entry.seq);
    const [row] = rows;
    if (!row || rows.length !== 1) {
      return;
    }
    if (ref === subject) {
      origin = row.operation;
    }
    const { id, actor, role, checkpoint } = row;
    decisions.push({ id, actor, role, checkpoint });
  }
  return { operation: origin, decisions };
}

export { causalSchema, type Decision, issuer, recordOrigin, resolvePath };
