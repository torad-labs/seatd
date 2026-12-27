import type { Fields } from "@seatd/program/reactions";
import { resumeBudget } from "../../run/cluster-budget.policy.ts";
import { duplicate } from "../../run/evidence.policy.ts";
import { duplicateTurn } from "../../run/keyed.policy.ts";
import {
  type Admission,
  advance,
  type CommitOptions,
  type Cut,
  type Entry,
  type History,
  initial,
  type Receipt,
  verifyLateReceipt,
} from "../../run/reactions.policy.ts";
import type { AwakeableRecord, FinalizerRecord } from "../../run/reactions.types.ts";
import { Broker } from "./broker.sqlite.ts";
import { recordOrigin } from "./causal.sqlite.ts";
import { type Cursors, positions, project } from "./projections.sqlite.ts";
import { type Capture, captureProof } from "./proof-revisions.sqlite.ts";
import {
  findAwakeableRun,
  readAwakeables,
  readFinalizers,
  receiptBytes,
  syncSideTables,
} from "./reactions-side.sqlite.ts";
import { initializeJournal } from "./schema.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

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
    initializeJournal(store.db);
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

  admission(run: string): Admission {
    return JSON.parse(this.current(run).admission);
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

  // An event is unique within its key, not across all events in that scope.
  // Superseded arrivals still take the archive path; they cannot open a turn.
  private repeatedTurn(run: string, cut: Cut, input: Extract<Entry["input"], { kind: "keyed" }>): boolean {
    if (cut.keyedScopes?.[input.scope]?.activeKey !== input.key) {
      return duplicateTurn(cut, input);
    }
    const prior = this.db
      .query<{ entry: string }, [string, string, string, string]>(
        `SELECT entry FROM reaction_entries WHERE run=? AND json_extract(entry,'$.input.kind')='keyed'
         AND json_extract(entry,'$.input.scope')=? AND json_extract(entry,'$.input.key')=?
         AND json_extract(entry,'$.input.event')=? ORDER BY seq LIMIT 1`,
      )
      .get(run, input.scope, input.key, input.event);
    if (!prior) {
      return false;
    }
    return duplicateTurn(cut, input, JSON.parse(prior.entry));
  }

  /** The row revision fences every input of this single-scope proposal, including its outbox. */
  commit(run: string, revision: number, { input, at }: CommitOptions): Cut | undefined {
    const row = this.current(run);
    if (row.revision !== revision) {
      return;
    }
    let before: Cut = JSON.parse(row.snapshot);
    if (input.kind === "keyed" && this.repeatedTurn(run, before, input)) {
      return before;
    }
    if (input.kind === "observe" && duplicate(before.frontier, input.fact)) {
      return before;
    }
    const admission: Admission = JSON.parse(row.admission);
    if (admission.plan.clusters?.length && before.clusterStartedAt === undefined) {
      before = resumeBudget(admission, before, row.started, this.history(run).entries);
    }
    if (before.phase === "closed" && input.kind === "receipt") {
      const sent = this.db
        .query<{ seq: number }, [string, string]>(
          `SELECT seq FROM reaction_entries WHERE run=? AND json_extract(entry,'$.input.kind')='dispatch'
         AND json_extract(entry,'$.cut.request.operation')=?`,
        )
        .get(run, input.receipt.request.operation);
      if (!sent) {
        throw new Error("Late receipt has no matching dispatch");
      }
      input = { kind: "lateReceipt", receipt: input.receipt, dispatch: sent.seq };
    }
    if (input.kind === "lateReceipt") {
      const dispatch = this.db
        .query<{ entry: string }, [string, number]>(
          "SELECT entry FROM reaction_entries WHERE run=? AND seq=?",
        )
        .get(run, input.dispatch);
      let prior: Entry | undefined;
      if (dispatch) {
        prior = JSON.parse(dispatch.entry);
      }
      verifyLateReceipt(admission, prior, input.receipt);
    }
    if ((input.kind === "receipt" || input.kind === "lateReceipt") && this.accepted(run, input.receipt)) {
      return before;
    }
    const { db } = this;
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
    const row = this.db
      .query<{ entry: string }, [string, string]>(
        "SELECT entry FROM reaction_entries WHERE run=? AND json_extract(entry, '$.input.kind')='awake' AND json_extract(entry,'$.input.token')=? LIMIT 1",
      )
      .get(run, token);
    if (!row) {
      return;
    }
    const { input, cut }: Entry = JSON.parse(row.entry);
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
  capture(run: string, options: { input: Capture; at: number }): void {
    this.db
      .transaction(() => {
        const row = this.current(run);
        captureProof(this.db, { run, row }, options, (input) => {
          this.commit(run, row.revision, { input, at: options.at });
        });
      })
      .immediate();
  }

  cursors(run: string): Cursors {
    return this.db.transaction(() => positions(this.db, run, this.read(run)))();
  }

  project(run: string, consumer: string, through: number): Cursors {
    return project(this.db, run, () => this.read(run), { consumer, through });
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
        ...this.db
          .query<{ legacyThrough: number }, [string]>(
            "SELECT through AS legacyThrough FROM reaction_legacy_prefix WHERE run=?",
          )
          .get(run),
        ...this.db
          .query<{ clusterThrough: number }, [string]>(
            "SELECT through AS clusterThrough FROM reaction_cluster_prefix WHERE run=?",
          )
          .get(run),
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
