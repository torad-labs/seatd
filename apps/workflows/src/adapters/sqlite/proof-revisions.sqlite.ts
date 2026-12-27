import type { Database } from "bun:sqlite";
import {
  changeOf,
  type Observation,
  observationBytes,
  receivedThrough,
  sources,
} from "../../run/evidence.policy.ts";
import type { Admission, Cut, Input } from "../../run/reactions.types.ts";

type Invalidation = Extract<Input, { kind: "invalidate" }>;
type Capture = Invalidation | Extract<Input, { kind: "observe" }>;
interface ProofRevision {
  readonly ordinal: number;
  readonly base: number;
  readonly at: number;
  readonly state: "open" | "invalidated";
  readonly input: Invalidation;
  readonly previous?: Observation;
}

function latest(db: Database, run: string): ProofRevision | undefined {
  const row = db
    .query<{ entry: string }, [string]>(
      "SELECT entry FROM proof_revisions WHERE run=? ORDER BY ordinal DESC LIMIT 1",
    )
    .get(run);
  if (!row) {
    return;
  }
  return JSON.parse(row.entry);
}

function positionOf(input: Capture): string {
  if (input.kind === "observe") {
    if (input.fact.sequence === undefined) {
      return JSON.stringify(["version", input.fact.id, input.fact.version]);
    }
    return JSON.stringify(["source", input.fact.producer, input.fact.generation, input.fact.sequence]);
  }
  return JSON.stringify(["invalidate", input.reason, input.version]);
}

function sourceOf(fact: Observation): string {
  return JSON.stringify([fact.producer, fact.generation]);
}

function repeated(db: Database, run: string, input: Capture, position: string): ProofRevision | undefined {
  const found = db
    .query<{ entry: string }, [string, string]>(
      "SELECT entry FROM proof_revisions WHERE run=? AND position=?",
    )
    .get(run, position);
  if (!found) {
    return;
  }
  const prior: ProofRevision = JSON.parse(found.entry);
  if (
    input.fact &&
    (!prior.input.fact || observationBytes(input.fact) !== observationBytes(prior.input.fact))
  ) {
    throw new Error("Conflicting evidence at a recorded source position");
  }
  return prior;
}

function replacement(
  db: Database,
  run: string,
  cut: Cut,
  fact: Observation,
): { previous: Observation; input: Invalidation } {
  const { frontier } = cut;
  const original = frontier?.mailbox.find((r) => r.fact.id === fact.id);
  if (!(frontier && original)) {
    throw new Error("No earlier evidence at this port");
  }
  const prior = db
    .query<{ entry: string }, [string, string]>(
      "SELECT entry FROM proof_revisions WHERE run=? AND port=? ORDER BY ordinal DESC LIMIT 1",
    )
    .get(run, fact.id);
  let previous = original.fact;
  if (prior) {
    previous = JSON.parse(prior.entry).input.fact;
  }
  const source = db
    .query<{ entry: string }, [string, string]>(
      "SELECT entry FROM proof_revisions WHERE run=? AND source=? ORDER BY ordinal DESC LIMIT 1",
    )
    .get(run, sourceOf(fact));
  let through = receivedThrough(frontier, fact);
  if (source) {
    through = JSON.parse(source.entry).input.fact.sequence;
  }
  const reason = changeOf(previous, fact, through);
  return { previous, input: { kind: "invalidate", reason, version: fact.version, fact } };
}

// The caller owns the same immediate transaction as the terminal CAS. Later revisions are
// evidence only: there is no new execution, delegated authority, deadline or launch key.
function revise(
  db: Database,
  state: { run: string; cut: Cut; revision: number; admission: Admission },
  change: { input: Capture; at: number },
  commit: (input: Invalidation) => void,
): ProofRevision {
  const { run, cut, revision, admission } = state;
  const { input, at } = change;
  const position = positionOf(input);
  const prior = repeated(db, run, input, position);
  if (prior) {
    return prior;
  }
  let update: { input: Invalidation; previous?: Observation };
  if (input.kind === "observe") {
    update = replacement(db, run, cut, input.fact);
  } else {
    update = { input };
  }
  const { version, reason, fact } = update.input;
  const last = latest(db, run);
  const terminal = cut.phase === "closed" && cut.cleanup !== "pending";
  if (
    !Number.isSafeInteger(version) ||
    version < admission.version ||
    (reason === "superseded" && version === admission.version) ||
    (!fact && last && version < last.input.version)
  ) {
    throw new Error("Invalid proof version");
  }
  let status: ProofRevision["state"] = "open";
  if (!terminal) {
    status = "invalidated";
    commit(update.input);
  }
  const entry: ProofRevision = {
    ordinal: (last?.ordinal ?? 0) + 1,
    base: revision,
    at,
    state: status,
    ...update,
  };
  let source: string | null = null;
  if (fact) {
    source = sourceOf(fact);
  }
  db.run("INSERT INTO proof_revisions VALUES(?,?,?,?,?,?)", [
    run,
    entry.ordinal,
    position,
    fact?.id ?? null,
    source,
    JSON.stringify(entry),
  ]);
  return entry;
}

function captureProof(
  db: Database,
  state: { run: string; row: { revision: number; snapshot: string; admission: string } },
  change: { input: Capture; at: number },
  commit: (input: Capture) => void,
): void {
  const { run, row } = state;
  const { input } = change;
  const cut: Cut = JSON.parse(row.snapshot);
  if (input.kind === "observe") {
    const prior = cut.frontier?.mailbox.find((r) => r.fact.id === input.fact.id);
    if (!prior) {
      commit(input);
      return;
    }
    if (observationBytes(prior.fact) === observationBytes(input.fact)) {
      return;
    }
  } else if (input.reason === "cancelled") {
    commit(input);
    return;
  }
  const admission: Admission = JSON.parse(row.admission);
  revise(db, { run, cut, revision: row.revision, admission }, change, commit);
}

function proofPositions(
  db: Database,
  run: string,
  cut: Cut,
): { sources: ReturnType<typeof sources>; proofRevision?: ProofRevision } {
  const positions = sources(cut.frontier);
  const proofRevision = latest(db, run);
  if (proofRevision) {
    updateSources(db, run, positions);
  }
  return { sources: positions, ...(proofRevision && { proofRevision }) };
}

function updateSources(
  db: Database,
  run: string,
  cursors: { producer: string; generation: number; received: number }[],
): void {
  const read = db.query<{ entry: string }, [string, string]>(
    "SELECT entry FROM proof_revisions WHERE run=? AND source=? ORDER BY ordinal DESC LIMIT 1",
  );
  for (const cursor of cursors) {
    const row = read.get(run, JSON.stringify([cursor.producer, cursor.generation]));
    if (row) {
      cursor.received = JSON.parse(row.entry).input.fact.sequence;
    }
  }
}

export type { Capture };
export { captureProof, proofPositions };
