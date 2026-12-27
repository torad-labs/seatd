import {
  type Allocation,
  allocate,
  record,
  type Snapshot,
  settle,
  stopAfter,
} from "../../../examples/programs/curriculum-capture.ts";
import { assess, type Recording, type Trial } from "../../../examples/programs/curriculum-examiner.ts";
import { trials } from "../../../packages/gym/src/gym.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { digest } from "./_curriculum-evidence.ts";

const ATTEMPT_MS = 20_000;
const STEPS = 3;

function roster(
  name: string,
  ids: string[],
  served: string,
  options: {
    minimum: number;
    repeats?: number;
    replacements?: number;
  },
): Snapshot {
  const repeats = options.repeats ?? 1;
  const physical = ids.length * repeats;
  if (!Number.isSafeInteger(options.minimum) || options.minimum < 0 || options.minimum > physical) {
    throw new Error("Invalid minimum for the declared roster");
  }
  if (physical === 0) {
    // An empty selection is a diagnostic result only. It is never submitted as a batch.
    return {
      served,
      minimum: 0,
      allocations: [],
      plan: {
        name,
        replacements: 0,
        maxSteps: STEPS,
        timeoutMs: ATTEMPT_MS,
        batch: { version: 1, slots: [], capacity: 1, maxActions: 0 },
      },
    };
  }
  const plan = trials(name, {
    trials: ids.map((id) => ({
      id,
      caseId: id,
      seed: id,
      attempt: "original",
      worldVersion: "1",
      evidenceVersion: "1",
    })),
    repeats,
    maxSteps: STEPS,
    concurrency: Math.max(1, physical),
    timeoutMs: ATTEMPT_MS,
    replacements: options.replacements ?? 0,
  });
  return { plan, served, minimum: options.minimum, allocations: [] };
}

/** Separate native evidence file. Never write to the program host's ledger. */
class Capture implements Disposable {
  private readonly store: WorkflowStore;
  private readonly key: string;

  constructor(path: string, initial: Snapshot) {
    this.store = new WorkflowStore(path);
    this.key = initial.plan.name;
    this.store.db.run(
      "CREATE TABLE IF NOT EXISTS cohorts(id TEXT PRIMARY KEY, contract TEXT, snapshot TEXT)",
    );
    const bytes = JSON.stringify(initial);
    this.store.db.run("INSERT OR IGNORE INTO cohorts VALUES(?,?,?)", [this.key, bytes, bytes]);
    const row = this.store.db
      .query<{ contract: string }, [string]>("SELECT contract FROM cohorts WHERE id=?")
      .get(this.key);
    if (row?.contract !== bytes) {
      this.store[Symbol.dispose]();
      throw new Error("Cannot substitute another cohort");
    }
  }

  [Symbol.dispose](): void {
    this.store[Symbol.dispose]();
  }

  read(): Snapshot {
    const row = this.store.db
      .query<{ snapshot: string }, [string]>("SELECT snapshot FROM cohorts WHERE id=?")
      .get(this.key);
    if (!row) {
      throw new Error("Missing cohort");
    }
    return JSON.parse(row.snapshot);
  }

  private save(snapshot: Snapshot): void {
    this.store.db.run("UPDATE cohorts SET snapshot=? WHERE id=?", [JSON.stringify(snapshot), this.key]);
  }

  begin(observations: { id: string; trial: Trial }[]): Allocation[] {
    return this.store.db
      .transaction(() => {
        const snapshot = this.read();
        const attempts = observations.map(({ id, trial }) => allocate(snapshot, id, digest([trial, []])));
        this.save(snapshot);
        return attempts;
      })
      .immediate();
  }

  append(observations: { id: string; trial: Trial; row: Recording }[]): ReturnType<typeof settle> {
    return this.store.db
      .transaction(() => {
        const snapshot = this.read();
        for (const { id, trial, row } of observations) {
          const verdict = assess(trial, row, snapshot.served);
          if (row.cleaned && verdict !== "unknown" && verdict !== "incomplete" && verdict !== "excluded") {
            const baseline = digest([trial, []]);
            let outcome: "invalid" | Exclude<typeof verdict, "infrastructure"> = "invalid";
            if (verdict !== "infrastructure") {
              outcome = verdict;
            }
            record(snapshot, id, {
              attempt: row.attempt,
              served: row.served,
              trace: digest(row),
              baseline,
              restored: digest([trial, row.restored]),
              outcome,
            });
          }
        }
        this.save(snapshot);
        return settle(snapshot);
      })
      .immediate();
  }

  stop(prefix: number, reason: string): ReturnType<typeof settle> {
    return this.store.db
      .transaction(() => {
        const stopped = stopAfter(this.read(), prefix, reason);
        this.save(stopped);
        return settle(stopped);
      })
      .immediate();
  }
}

export { Capture, roster };
