import type { Fields } from "@seatd/program/reactions";
import { duplicate, sources } from "../../run/evidence.policy.ts";
import {
  type Admission,
  advance,
  type CommitOptions,
  type Cut,
  type Entry,
  type History,
  initial,
  type Receipt,
} from "../../run/reactions.policy.ts";
import type { AwakeableRecord, FinalizerRecord } from "../../run/reactions.types.ts";
import { Broker } from "./broker.sqlite.ts";
import { causalSchema, recordOrigin } from "./causal.sqlite.ts";
import {
  findAwakeableRun,
  readAwakeables,
  readFinalizers,
  SIDE_SCHEMA,
  syncSideTables,
} from "./reactions-side.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS reaction_runs(
    run TEXT PRIMARY KEY, principal TEXT NOT NULL, launch_key TEXT NOT NULL,
    admission TEXT NOT NULL, started INTEGER NOT NULL, revision INTEGER NOT NULL,
    phase TEXT NOT NULL, deadline INTEGER NOT NULL, snapshot TEXT NOT NULL,
    UNIQUE(principal,launch_key));
  CREATE INDEX IF NOT EXISTS reaction_ready ON reaction_runs(phase,deadline);
  CREATE TABLE IF NOT EXISTS reaction_projections(
    run TEXT NOT NULL REFERENCES reaction_runs(run) ON DELETE CASCADE,
    consumer TEXT NOT NULL, through INTEGER NOT NULL, PRIMARY KEY(run,consumer));
  CREATE TABLE IF NOT EXISTS reaction_entries(
    run TEXT NOT NULL REFERENCES reaction_runs(run), seq INTEGER NOT NULL,
    entry TEXT NOT NULL, PRIMARY KEY(run,seq));
  CREATE INDEX IF NOT EXISTS reaction_receipts ON reaction_entries(run,json_extract(entry, '$.input.receipt.request.operation'));
  ${causalSchema}
  ${SIDE_SCHEMA}`;

function receiptBytes(receipt: Receipt): string {
  const { findings, ...proof } = receipt;
  if (findings === undefined) {
    return JSON.stringify(proof);
  }
  const entries = Object.keys(findings)
    .toSorted((left, right) => Number(left > right) - Number(left < right))
    .map((key) => [key, findings[key]]);
  return JSON.stringify({ ...proof, findings: entries });
}

interface Cursors {
  revision: number;
  sources: ReturnType<typeof sources>;
  projections: { consumer: string; through: number; lag: number }[];
}

const maxConsumers = 64;
const consumerName = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u;

interface Row {
  admission: string;
  started: number;
  revision: number;
  snapshot: string;
}

/** Installed only when the coordinator opens the subscription surface. */
class ReactionStore {
  private readonly db: WorkflowStore["db"];
  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.db.transaction(() => this.db.run(SCHEMA)).immediate();
  }
  private current(run: string): Row {
    const row = this.db.query<Row, [string]>("SELECT * FROM reaction_runs WHERE run=?").get(run);
    if (!row) {
      throw new Error(`Unknown subscription run: ${run}`);
    }
    return row;
  }

  admit(admission: Admission, at: number): void {
    const { db } = this;
    const cut = initial(admission, at);
    const { binding, principal, launchKey } = admission;
    const run = admission.run ?? binding.realm.run;
    const wire = JSON.stringify({ ...admission, objective: admission.plan.objective });
    db.transaction(() => {
      const existing = db
        .query<Row, [string, string, string]>(
          "SELECT * FROM reaction_runs WHERE run=? OR (principal=? AND launch_key=?)",
        )
        .get(run, principal, launchKey);
      if (existing) {
        if (existing.admission !== wire) {
          throw new Error(`Conflicting subscription admission: ${run}`);
        }
        return;
      }
      db.run("INSERT INTO reaction_runs VALUES (?,?,?,?,?,0,?,?,?)", [
        run,
        principal,
        launchKey,
        wire,
        at,
        cut.phase,
        cut.deadline,
        JSON.stringify(cut),
      ]);
    }).immediate();
  }

  private accepted(run: string, incoming: Receipt): boolean {
    const prior = this.db
      .query<{ proof: string }, [string, string]>(
        `SELECT json_extract(entry, '$.input.receipt') AS proof FROM reaction_entries
      WHERE run=? AND json_extract(entry, '$.input.receipt.request.operation')=?`,
      )
      .get(run, incoming.request.operation);
    if (!prior) {
      return false;
    }
    if (receiptBytes(JSON.parse(prior.proof)) !== receiptBytes(incoming)) {
      throw new Error("Conflicting receipt for settled operation");
    }
    return true;
  }

  read(run: string): { revision: number; cut: Cut } {
    const row = this.current(run);
    return { revision: row.revision, cut: JSON.parse(row.snapshot) };
  }

  /** The row revision fences every input of this single-scope proposal, including its outbox. */
  commit(run: string, revision: number, { input, at }: CommitOptions): Cut | undefined {
    const row = this.current(run);
    if (row.revision !== revision) {
      return;
    }
    const before: Cut = JSON.parse(row.snapshot);
    if (input.kind === "observe" && duplicate(before.frontier, input.fact)) {
      return before;
    }
    if ((input.kind === "receipt" || input.kind === "lateReceipt") && this.accepted(run, input.receipt)) {
      return before;
    }
    const { db } = this;
    const admission: Admission = JSON.parse(row.admission);
    return db
      .transaction(() => {
        const step = { seq: revision + 1, at, input: this.reconcile(input, admission, before) };
        const cut = advance(admission, before, step);
        const changed = db.run(
          "UPDATE reaction_runs SET revision=?, phase=?, deadline=?, snapshot=? WHERE run=? AND revision=?",
          [step.seq, cut.phase, cut.deadline, JSON.stringify(cut), run, revision],
        );
        if (!changed.changes) {
          return;
        }
        db.run("INSERT INTO reaction_entries VALUES (?,?,?)", [
          run,
          step.seq,
          JSON.stringify({ ...step, cut }),
        ]);
        recordOrigin(db, run, before, { ...step, cut });
        syncSideTables(db, run, cut);
        return cut;
      })
      .immediate();
  }

  priorWake(run: string, token: string, payload: Fields): Cut | undefined {
    const row = this.db.query<{entry:string},[string,string]>(
      "SELECT entry FROM reaction_entries WHERE run=? AND json_extract(entry, '$.input.kind')='awake' AND json_extract(entry,'$.input.token')=? LIMIT 1",
    ).get(run,token);
    if (!row) {
      return;
    }
    const {input,cut}:Entry=JSON.parse(row.entry);
    if (input.kind !== "awake" || !Bun.deepEquals(input.payload, payload)) {
      throw new Error("Conflicting callback payload");
    }
    return cut;
  }

  resolveAwakeable(token: string, payload: Fields, options: { readonly at: number }): Cut | undefined {
    return this.db
      .transaction(() => {
        const run = findAwakeableRun(this.db, token);
        const prior = this.priorWake(run, token, payload);
        if (prior) {
          return prior;
        }
        const { revision } = this.current(run);
        return this.commit(run, revision, { input: { kind: "awake", token, payload }, at: options.at });
      })
      .immediate();
  }

  awakeables(run: string): AwakeableRecord[] {
    return readAwakeables(this.db, run);
  }

  finalizers(run: string): FinalizerRecord[] {
    return readFinalizers(this.db, run);
  }

  private reconcile(
    input: CommitOptions["input"],
    admission: Admission,
    before: Cut,
  ): CommitOptions["input"] {
    if (input.kind === "unknown" && admission.plan.endpoint?.confinement && before.request) {
      const receipt = new Broker(this.db).proof(admission.launchKey, before.request);
      if (receipt) {
        return { kind: "receipt", receipt };
      }
    }
    return input;
  }

  /** Serialize capture with the terminal compare-and-swap, not the observer's last read. */
  capture(
    run: string,
    options: Pick<CommitOptions, "at"> & {
      input: Extract<CommitOptions["input"], { kind: "invalidate" | "observe" }>;
    },
  ): void {
    this.db
      .transaction(() => {
        const { revision } = this.current(run);
        this.commit(run, revision, options);
      })
      .immediate();
  }

  private positions(run: string): Cursors {
    const { revision, cut } = this.read(run);
    const projections = this.db
      .query<{ consumer: string; through: number }, [string]>(
        "SELECT consumer,through FROM reaction_projections WHERE run=? ORDER BY consumer",
      )
      .all(run)
      .map((row) => ({ ...row, lag: revision - row.through }));
    return { revision, sources: sources(cut.frontier), projections };
  }

  cursors(run: string): Cursors {
    return this.db.transaction(() => this.positions(run))();
  }

  /** A projection follows committed journal revisions, never the reducer's delivery cursor. */
  project(run: string, consumer: string, through: number): Cursors {
    if (typeof consumer !== "string" || !consumerName.test(consumer) || !Number.isSafeInteger(through)) {
      throw new Error("Invalid projection cursor");
    }
    return this.db
      .transaction(() => {
        const { revision, projections } = this.positions(run);
        const prior = projections.find((row) => row.consumer === consumer);
        if (through < (prior?.through ?? 0) || through > revision) {
          throw new Error("Projection must advance within committed history");
        }
        if (!prior && projections.length >= maxConsumers) {
          throw new Error("Projection limit reached");
        }
        this.db.run(
          `INSERT INTO reaction_projections VALUES (?,?,?)
           ON CONFLICT(run,consumer) DO UPDATE SET through=excluded.through`,
          [run, consumer, through],
        );
        return this.positions(run);
      })
      .immediate();
  }

  history(run: string): History {
    const { db } = this;
    return db.transaction(() => {
      const { admission, started, revision } = this.current(run);
      const rows = db
        .query<{ entry: string }, [string]>("SELECT entry FROM reaction_entries WHERE run=? ORDER BY seq")
        .all(run);
      if (rows.length !== revision) {
        throw new Error(`Missing reaction entries for ${run}`);
      }
      return {
        admission: JSON.parse(admission),
        started,
        entries: rows.map((row): Entry => JSON.parse(row.entry)),
      };
    })();
  }

  list(): string[] {
    return this.db
      .query<{ run: string }, []>("SELECT run FROM reaction_runs ORDER BY started,run")
      .all()
      .map((row) => row.run);
  }

  unfinished(): string[] {
    return this.db
      .query<{ run: string }, []>(
        "SELECT run FROM reaction_runs WHERE phase <> 'closed' ORDER BY deadline,run",
      )
      .all()
      .map((row) => row.run);
  }
}

function reactions(store: WorkflowStore): ReactionStore {
  return new ReactionStore(store);
}

export { reactions };
