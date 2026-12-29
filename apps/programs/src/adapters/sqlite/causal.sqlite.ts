import { resolveCapabilityAction } from "../../run/cluster-order.policy.ts";
import type { Admission, Cut, Entry } from "../../run/reactions.types.ts";
import { declarations, training } from "./tap-fields.sqlite.ts";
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
  // Pin only the serving assertion received on the authenticated decision channel.
  let { checkpoint } = menu;
  if (menu.policyMode === "model") {
    const served = input.kind === "select" && input.servedCheckpoint;
    if (actor !== menu.role || actor === "host" || actor === "rule" || served !== menu.checkpoint) {
      checkpoint = "";
    }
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
  if (mode === "model" && (actor !== role || actor === "host" || actor === "rule" || checkpoint === "")) {
    return { id, actor, role, checkpoint: "", mode: "unverified" };
  }
  return { id, actor, role, checkpoint, mode };
}

interface Search {
  refs: Set<string>;
  reportAction: string;
  outcome: string;
  suite: unknown;
  direct: Decision | null;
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
}

function admissionFor(db: Database, run: string): Admission {
  const row = db
    .query<{ admission: string }, [string]>("SELECT admission FROM reaction_runs WHERE run=?")
    .get(run);
  if (!row) {
    throw new Error("Missing admission");
  }
  const admission: Admission = JSON.parse(row.admission);
  return admission;
}

function reportCodes(db: Database, run: string, search: Search): string[] {
  const admission = admissionFor(db, run);
  const owner = issuer(admission, search.reportAction);
  if (owner === undefined) {
    return [];
  }
  return declarations(admission, owner)
    .filter((rule) => rule.on === search.outcome && rule.issuer === owner && rule.suite === search.suite)
    .flatMap((rule) => Object.keys(rule.translate));
}

function applications(db: Database, run: string, search: Search): (ref: string) => Applied[] {
  const lookup = db.query<Applied, [string, string, number, number, string, string, string, string]>(
    `SELECT o.*,p.mode,p.learning,json_extract(e.entry,'$.input.receipt.fields') AS fields,
      json_extract(e.entry,'$.input.receipt.assisted') AS assisted
      FROM reaction_entries e
      JOIN reaction_origins o ON o.run=e.run AND o.operation=json_extract(e.entry,'$.input.receipt.request.operation')
      LEFT JOIN reaction_origin_policies p ON p.run=o.run AND p.operation=o.operation
      WHERE e.run=? AND json_extract(e.entry,'$.input.kind')='receipt'
      AND json_extract(e.entry,'$.input.receipt.fields.subject')=?
      AND json_extract(e.entry,'$.input.receipt.request.inputVersion')=? AND e.seq<?
      AND json_extract(e.entry,'$.cut.event')=json_extract(e.entry,'$.input.receipt.outcome')
      AND NOT (p.learning IS 0 AND json_extract(e.entry,'$.input.receipt.request.action')=?
        AND json_extract(e.entry,'$.input.receipt.outcome') IS ?
        AND json_extract(e.entry,'$.input.receipt.fields.suite') IS ?
        AND EXISTS(SELECT 1 FROM json_each(?) WHERE value IS json_extract(e.entry,'$.input.receipt.fields.code'))
        AND json_extract(json_extract(e.entry,'$.input.receipt.request.payload'),'$.arguments.subject')
          IS json_extract(e.entry,'$.input.receipt.fields.subject'))`,
  );
  const codes = JSON.stringify(reportCodes(db, run, search));
  return (ref: string): Applied[] =>
    lookup.all(
      run,
      ref,
      search.inputVersion,
      search.seq,
      search.reportAction,
      search.outcome,
      String(search.suite),
      codes,
    );
}

function collect(db: Database, run: string, search: Search): Path | Blocked | undefined {
  const { refs, direct, operation, subject } = search;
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
      decisions.push(decision(row));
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
function resolvePath(db: Database, run: string, entry: Entry): Path | Blocked | undefined {
  if (entry.input.kind !== "receipt") {
    return;
  }
  const { fields } = entry.input.receipt;
  if (entry.input.receipt.assisted || !fields || !training(fields)) {
    return { restriction: "restricted-report" };
  }
  return appliedPath(db, run, entry);
}

// Only the operation may be compared for a non-teaching practice verdict.
// Never release its fields or decisions, or relax effect/decision permissions.
function verdictOrigin(db: Database, run: string, entry: Entry): string | undefined {
  if (entry.input.kind !== "receipt") {
    return;
  }
  const split = entry.input.receipt.fields?.split;
  if (split !== "training" && split !== "train") {
    return;
  }
  const path = appliedPath(db, run, entry, true);
  if (path && !("restriction" in path)) {
    return path.operation;
  }
}

function appliedPath(
  db: Database,
  run: string,
  entry: Entry,
  comparisonOnly = false,
): Path | Blocked | undefined {
  if (entry.input.kind !== "receipt" || !entry.input.receipt.fields) {
    return;
  }
  const { request, fields } = entry.input.receipt;
  const { operation, inputVersion } = request;
  // A recheck selected by a non-teaching decision can contradict the
  // named application but cannot supply a recipient or become that application.
  let direct = originFor(db, run, operation);
  if (comparisonOnly && direct && direct.learning !== 1) {
    direct = null;
  }
  if (direct && direct.learning !== 1) {
    return { restriction: "restricted-decision" };
  }
  let applied: Decision | null = null;
  if (direct) {
    applied = decision(direct);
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
    const search = {
      refs,
      reportAction: request.action,
      outcome: entry.input.receipt.outcome,
      suite: fields.suite,
      direct: applied,
      operation,
      inputVersion,
      subject,
      seq: entry.seq,
    };
    return collect(db, run, search);
  }
}

export { admissionFor, causalSchema, type Decision, issuer, recordOrigin, resolvePath, verdictOrigin };
