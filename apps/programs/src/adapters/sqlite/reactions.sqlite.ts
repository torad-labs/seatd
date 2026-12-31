import type { Fields } from "@seatd/program/reactions";
import { resumeBudget } from "../../run/cluster-budget.policy.ts";
import { duplicate } from "../../run/evidence.policy.ts";
import { workingSet } from "../../run/reaction-window.policy.ts";
import {
  type Admission,
  advance,
  type CommitOptions,
  type Cut,
  type Entry,
  type History,
  initial,
} from "../../run/reactions.policy.ts";
import type { EpochHistory, ServiceEpochSummary } from "../../run/service-epoch.policy.ts";
import { Broker } from "./broker.sqlite.ts";
import { recordOrigin } from "./causal.sqlite.ts";
import { type Cursors, positions, project } from "./projections.sqlite.ts";
import { type Capture, captureProof } from "./proof-revisions.sqlite.ts";
import { ReactionQueries } from "./reaction-queries.sqlite.ts";
import {
  recordServiceDispatch,
  repeatedTurn,
  staleKey,
  syncSideTables,
  turnPrefix,
  verifiedInput,
} from "./reactions-side.sqlite.ts";
import { initializeJournal } from "./schema.sqlite.ts";
import {
  listServiceEpochs,
  readServiceEpochHistory,
  recordServiceEpochRollover,
} from "./service-epochs.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

interface Row {
  admission: string;
  started: number;
  revision: number;
  snapshot: string;
}

/** Installed only when the coordinator opens the subscription surface. */
class ReactionStore {
  readonly queries: ReactionQueries;
  private readonly db: WorkflowStore["db"];
  constructor(store: WorkflowStore) {
    this.db = store.db;
    this.queries = new ReactionQueries(store.db);
    initializeJournal(store.db);
  }
  private current(run: string): Row {
    const row = this.db.query<Row, [string]>("SELECT * FROM reaction_runs WHERE run=?").get(run);
    if (!row) {
      throw new Error(
        `No run ${run} in this store: it was never admitted here, or it was archived, so there is nothing of it to read or recover. seatd list shows the runs this store has; seatd run with --id ${run} starts it`,
      );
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

  read(run: string): { revision: number; cut: Cut } {
    const row = this.current(run);
    return { revision: row.revision, cut: JSON.parse(row.snapshot) };
  }

  /** The row revision fences every input of this single-scope proposal, including its outbox. */
  commit(run: string, revision: number, { input, at, serviceLaunch }: CommitOptions): Cut | undefined {
    const row = this.current(run);
    if (row.revision !== revision) {
      return;
    }
    let before: Cut = JSON.parse(row.snapshot);
    if (input.kind === "keyed" && repeatedTurn(this.db, run, { cut: before, input })) {
      return before;
    }
    if (input.kind === "observe" && duplicate(before.frontier, input.fact)) {
      return before;
    }
    const admission: Admission = JSON.parse(row.admission);
    if (admission.plan.clusters?.length && before.clusterStartedAt === undefined) {
      before = resumeBudget(admission, before, row.started, this.history(run).entries);
    }
    input = verifiedInput(this.db, run, { input, admission, phase: before.phase });
    if (
      (input.kind === "receipt" || input.kind === "lateReceipt") &&
      this.queries.accepted(run, input.receipt)
    ) {
      return before;
    }
    const { db } = this;
    return db
      .transaction(() =>
        this.applyCommittedStep(run, revision, { admission, before, input, at, serviceLaunch }),
      )
      .immediate();
  }

  private applyCommittedStep(
    run: string,
    revision: number,
    options: {
      readonly admission: Admission;
      readonly before: Cut;
      readonly input: Entry["input"];
      readonly at: number;
      readonly serviceLaunch: CommitOptions["serviceLaunch"];
    },
  ): Cut | undefined {
    const { db } = this;
    const { admission, before, input, at, serviceLaunch } = options;
    const step = { seq: revision + 1, at, input: this.reconcile(input, admission, before) };
    const next = advance(admission, before, { ...step, isStale: staleKey(db, run, before, step.input) });
    const cut = workingSet(before, next);
    const changed = db.run(
      "UPDATE reaction_runs SET revision=?, phase=?, deadline=?, snapshot=? WHERE run=? AND revision=?",
      [step.seq, cut.phase, cut.deadline, JSON.stringify(cut), run, revision],
    );
    if (!changed.changes) {
      return;
    }
    recordServiceDispatch(db, run, { input: step.input, cut, serviceLaunch });
    this.queries.fence();
    db.run("INSERT INTO reaction_entries VALUES (?,?,?)", [
      run,
      step.seq,
      JSON.stringify({ ...step, compact: true, cut }),
    ]);
    recordOrigin(db, run, before, { ...step, cut });
    recordServiceEpochRollover(db, run, {
      admission,
      before,
      after: cut,
      throughSeq: step.seq,
      at,
    });
    syncSideTables(db, run, next);
    return cut;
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
        ...turnPrefix(db, run),
        admission: JSON.parse(admission),
        started,
        entries: rows.map((row): Entry => JSON.parse(row.entry)),
      };
    })();
  }

  epochs(run: string): readonly ServiceEpochSummary[] {
    return this.db.transaction(() => {
      this.current(run);
      return listServiceEpochs(this.db, run);
    })();
  }

  epochHistory(run: string, epoch: number): EpochHistory {
    return this.db.transaction(() => {
      const row = this.current(run);
      return readServiceEpochHistory(this.db, run, { epoch, row });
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

export { ReactionStore };
