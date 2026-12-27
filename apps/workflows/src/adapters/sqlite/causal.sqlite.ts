import { resolveCapabilityAction } from "../../run/cluster-order.policy.ts";
import type { Admission, Cut, Entry } from "../../run/reactions.types.ts";
import { training } from "./tap-fields.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type Database = WorkflowStore["db"];
interface Decision {
  id: string;
  actor: string;
  role: string;
  checkpoint: string;
  mode?: string | undefined;
}

const causalSchema = `
  CREATE TABLE IF NOT EXISTS reaction_origins(
    run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    operation TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL,
    actor TEXT NOT NULL, role TEXT NOT NULL, checkpoint TEXT NOT NULL,
    PRIMARY KEY(run,operation));
  CREATE TABLE IF NOT EXISTS reaction_origin_policies(
    run TEXT NOT NULL, operation TEXT NOT NULL, mode TEXT NOT NULL, learning INTEGER NOT NULL,
    PRIMARY KEY(run,operation),
    FOREIGN KEY(run,operation) REFERENCES reaction_origins(run,operation) ON DELETE CASCADE);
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
  let { checkpoint } = menu;
  if (input.kind === "select" && actor === menu.role && menu.policyMode === "model") {
    checkpoint = input.servedCheckpoint ?? checkpoint;
  }
  db.run("INSERT INTO reaction_origins VALUES (?,?,?,?,?,?,?)", [
    run,
    cut.request.operation,
    seq,
    `${menu.decision}:${menu.revision}`,
    actor,
    menu.role,
    checkpoint,
  ]);
  db.run("INSERT INTO reaction_origin_policies VALUES (?,?,?,?)", [
    run,
    cut.request.operation,
    menu.policyMode ?? "human",
    Number(menu.isLearningAllowed !== false),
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

interface Blocked {
  restriction: "restricted-effect" | "restricted-decision" | "restricted-report";
}

interface Origin extends Decision {
  operation: string;
  learning: number | null;
}

function decision({ id, actor, role, checkpoint, mode }: Origin): Decision {
  return { id, actor, role, checkpoint, mode };
}

interface Search {
  refs: Set<string>;
  direct: Origin | null;
  operation: string;
  inputVersion: number;
  subject: string;
  seq: number;
}

function references(
  payload: string,
  context: { subject: string; contributor: unknown; direct: Origin | null },
): Set<string> | undefined {
  const { subject, contributor, direct } = context;
  const body: { arguments?: Record<string, unknown> } = JSON.parse(payload);
  if (!direct && body.arguments?.subject !== subject) {
    return;
  }
  const refs = new Set<string>();
  if (!direct) {
    refs.add(subject);
  }
  if (contributor !== undefined) {
    if (typeof contributor !== "string" || body.arguments?.contributor !== contributor) {
      return;
    }
    if (contributor !== subject) {
      refs.add(contributor);
    }
  }
  return refs;
}

function collect(db: Database, run: string, search: Search): Path | Blocked | undefined {
  const { refs, direct, operation, inputVersion, subject, seq } = search;
  // Inspect all matches before treating a missing or ambiguous link as unresolved.
  // A denied second contributor must not disappear behind a permitted first one.
  const lookup = db.query<
    Origin & { fields: string; assisted: number | null },
    [string, string, number, number]
  >(
    `SELECT o.*,p.mode,p.learning,json_extract(e.entry,'$.input.receipt.fields') AS fields, json_extract(e.entry,'$.input.receipt.assisted') AS assisted
      FROM reaction_entries e
      JOIN reaction_origins o ON o.run=e.run AND o.operation=json_extract(e.entry,'$.input.receipt.request.operation')
      LEFT JOIN reaction_origin_policies p ON p.run=o.run AND p.operation=o.operation
      WHERE e.run=? AND json_extract(e.entry,'$.input.kind')='receipt'
      AND json_extract(e.entry,'$.input.receipt.fields.subject')=?
      AND json_extract(e.entry,'$.input.receipt.request.inputVersion')=? AND e.seq<?
      AND json_extract(e.entry,'$.cut.event')=json_extract(e.entry,'$.input.receipt.outcome')`,
  );
  const decisions: Decision[] = [];
  if (direct) {
    decisions.push(decision(direct));
  }
  let origin = operation;
  for (const ref of refs) {
    const rows = lookup.all(run, ref, inputVersion, seq);
    if (rows.some((match) => Boolean(match.assisted) || !training(JSON.parse(match.fields)))) {
      return { restriction: "restricted-effect" };
    }
    if (rows.some((match) => match.learning !== 1)) {
      return { restriction: "restricted-decision" };
    }
    const [row] = rows;
    if (row && rows.length === 1) {
      if (ref === subject) {
        origin = row.operation;
      }
      decisions.push(decision(row));
    }
  }
  if (decisions.length === refs.size + Number(direct !== null)) {
    return { operation: origin, decisions };
  }
}

// A checker can attest an earlier subject only when the dispatched request named
// that same immutable subject. Never join by event proximity or current state.
function resolvePath(db: Database, run: string, entry: Entry): Path | Blocked | undefined {
  if (entry.input.kind !== "receipt") {
    return;
  }
  const { request, fields } = entry.input.receipt;
  if (entry.input.receipt.assisted || !fields || !training(fields)) {
    return { restriction: "restricted-report" };
  }
  const { operation, inputVersion } = request;
  const direct = db
    .query<Origin, [string, string]>(
      `SELECT o.*,p.mode,p.learning FROM reaction_origins o
       LEFT JOIN reaction_origin_policies p USING(run,operation)
       WHERE o.run=? AND o.operation=?`,
    )
    .get(run, operation);
  if (direct && direct.learning !== 1) {
    return { restriction: "restricted-decision" };
  }
  if (direct && fields.contributor === undefined) {
    return { operation, decisions: [decision(direct)] };
  }
  const { subject, contributor } = fields;
  if (typeof subject !== "string" || subject.length === 0) {
    return;
  }
  const refs = references(request.payload, { subject, contributor, direct });
  if (refs) {
    return collect(db, run, { refs, direct, operation, inputVersion, subject, seq: entry.seq });
  }
}

export { causalSchema, type Decision, issuer, recordOrigin, resolvePath };
