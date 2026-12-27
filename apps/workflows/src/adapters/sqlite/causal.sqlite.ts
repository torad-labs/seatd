import type { Fields } from "@seatd/program/reactions";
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
  // A selection identifies the requested policy, never the serving model.
  let { checkpoint } = menu;
  if (menu.policyMode === "model") {
    checkpoint = "";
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

type Attest = (action: string, event: string, fields: Fields) => string | undefined;

function decision({ id, actor, role, checkpoint, mode }: Origin, served: string | undefined): Decision {
  if (mode !== "model") {
    return { id, actor, role, checkpoint, mode };
  }
  // Reconstruct even old origins from their own applied receipt, not a later verdict.
  if (actor === role && actor !== "host" && actor !== "rule" && served?.trim()) {
    return { id, actor, role, checkpoint: served, mode };
  }
  return { id, actor, role, checkpoint: "", mode: "unverified" };
}

interface Search {
  refs: Set<string>;
  direct: Decision | null;
  attest: Attest | undefined;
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

interface Applied extends Origin {
  fields: string;
  assisted: number | null;
  action: string;
  event: string;
}

function applications(db: Database, run: string, search: Search): (ref: string) => Applied[] {
  const lookup = db.query<Applied, [string, string, number, number]>(
    `SELECT o.*,p.mode,p.learning,json_extract(e.entry,'$.input.receipt.fields') AS fields,
      json_extract(e.entry,'$.input.receipt.assisted') AS assisted,
      json_extract(e.entry,'$.input.receipt.request.action') AS action,
      json_extract(e.entry,'$.input.receipt.outcome') AS event
      FROM reaction_entries e
      JOIN reaction_origins o ON o.run=e.run AND o.operation=json_extract(e.entry,'$.input.receipt.request.operation')
      LEFT JOIN reaction_origin_policies p ON p.run=o.run AND p.operation=o.operation
      WHERE e.run=? AND json_extract(e.entry,'$.input.kind')='receipt'
      AND json_extract(e.entry,'$.input.receipt.fields.subject')=?
      AND json_extract(e.entry,'$.input.receipt.request.inputVersion')=? AND e.seq<?
      AND json_extract(e.entry,'$.cut.event')=json_extract(e.entry,'$.input.receipt.outcome')`,
  );
  return (ref: string): Applied[] => lookup.all(run, ref, search.inputVersion, search.seq);
}

function collect(db: Database, run: string, search: Search): Path | Blocked | undefined {
  const { refs, direct, operation, subject, attest } = search;
  // Inspect all matches before treating a missing or ambiguous link as unresolved.
  // A denied second contributor must not disappear behind a permitted first one.
  const lookup = applications(db, run, search);
  const decisions: Decision[] = [];
  if (direct) {
    decisions.push(direct);
  }
  let origin = operation;
  for (const ref of refs) {
    const rows = lookup(ref);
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
      decisions.push(decision(row, attest?.(row.action, row.event, JSON.parse(row.fields))));
    }
  }
  if (decisions.length === refs.size + Number(direct !== null)) {
    return { operation: origin, decisions };
  }
}

function originFor(db: Database, run: string, operation: string): Origin | null {
  return db
    .query<Origin, [string, string]>(
      `SELECT o.*,p.mode,p.learning FROM reaction_origins o
       LEFT JOIN reaction_origin_policies p USING(run,operation)
       WHERE o.run=? AND o.operation=?`,
    )
    .get(run, operation);
}

// A checker can attest an earlier subject only when the dispatched request named
// that same immutable subject. Never join by event proximity or current state.
function resolvePath(db: Database, run: string, entry: Entry, attest?: Attest): Path | Blocked | undefined {
  if (entry.input.kind !== "receipt") {
    return;
  }
  const { request, fields, outcome } = entry.input.receipt;
  if (entry.input.receipt.assisted || !fields || !training(fields)) {
    return { restriction: "restricted-report" };
  }
  const { operation, inputVersion } = request;
  const direct = originFor(db, run, operation);
  if (direct && direct.learning !== 1) {
    return { restriction: "restricted-decision" };
  }
  let applied: Decision | null = null;
  if (direct) {
    applied = decision(direct, attest?.(request.action, outcome, fields));
    if (fields.contributor === undefined) {
      return { operation, decisions: [applied] };
    }
  }
  const { subject, contributor } = fields;
  if (typeof subject !== "string" || subject.length === 0) {
    return;
  }
  const refs = references(request.payload, { subject, contributor, direct });
  if (refs) {
    const search = { refs, direct: applied, operation, inputVersion, subject, seq: entry.seq, attest };
    return collect(db, run, search);
  }
}

export { causalSchema, type Decision, issuer, recordOrigin, resolvePath };
