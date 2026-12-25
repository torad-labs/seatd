import { Database } from "bun:sqlite";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { Json, Output } from "@seatd/workflow/plan";
import type { Graph } from "../../run/graph.types.ts";

interface Summary {
  id: string;
  status: string;
  revision: number;
  digest: string;
}
interface Checkpoint {
  seq: number;
  offset: number;
}
type Apply = (graph: Graph) => void;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS runs(
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, digest TEXT NOT NULL,
    status TEXT NOT NULL, graph TEXT NOT NULL, cleanup INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS plans(digest TEXT PRIMARY KEY, plan TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pipe_facts(
    run TEXT NOT NULL REFERENCES runs(id), source TEXT NOT NULL,
    seq INTEGER NOT NULL, frame TEXT NOT NULL, PRIMARY KEY(run, source, seq));
  CREATE TABLE IF NOT EXISTS pipe_events(
    run TEXT NOT NULL REFERENCES runs(id), effect TEXT NOT NULL,
    seq INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY(run, effect, seq));
  CREATE TABLE IF NOT EXISTS derived_events(
    run TEXT NOT NULL REFERENCES runs(id), effect TEXT NOT NULL, seq INTEGER NOT NULL,
    place INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY(run, effect, seq, place));
  CREATE TABLE IF NOT EXISTS translator_states(
    run TEXT NOT NULL REFERENCES runs(id), source TEXT NOT NULL,
    state TEXT NOT NULL, PRIMARY KEY(run, source));
  CREATE TABLE IF NOT EXISTS cursors(
    run TEXT NOT NULL REFERENCES runs(id), source TEXT NOT NULL,
    seq INTEGER NOT NULL, offset INTEGER NOT NULL, PRIMARY KEY(run, source));
  CREATE TABLE IF NOT EXISTS endings(run TEXT PRIMARY KEY, at INTEGER NOT NULL);
  INSERT OR IGNORE INTO endings
    SELECT id, CAST(strftime('%s','now') AS INTEGER) * 1000 FROM runs WHERE status<>'running';
  PRAGMA user_version = 1;`;

/** What is kept of a run beside its graph. */
const PARTS = ["pipe_facts", "pipe_events", "derived_events", "translator_states", "cursors"];

const LONG_WAIT_MS = 20_000;

class WorkflowStore implements Disposable {
  private readonly changes = new EventTarget();

  /** A committed cursor can be resumed across coordinator restarts. Only signal after COMMIT. */
  async nextCase(id: string, cursor: number, signal?: AbortSignal): Promise<unknown> {
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      throw new Error("invalid case cursor");
    }
    signal?.throwIfAborted();
    const current = this.read(id);
    const event = current.caseEvents?.[cursor];
    if (event || current.status !== "running") {
      return { cursor: cursor + Number(event !== undefined), event, status: current.status };
    }
    const waiting = Promise.withResolvers<void>();
    const wake = (): void => waiting.resolve();
    const timer = setTimeout(wake, LONG_WAIT_MS);
    this.changes.addEventListener(id, wake);
    signal?.addEventListener("abort", wake, { once: true });
    try {
      await waiting.promise;
      signal?.throwIfAborted();
      const latest = this.read(id);
      const next = latest.caseEvents?.[cursor];
      return { cursor: cursor + Number(next !== undefined), event: next, status: latest.status };
    } finally {
      signal?.removeEventListener("abort", wake);
      clearTimeout(timer);
      this.changes.removeEventListener(id, wake);
    }
  }
  readonly db: Database;
  constructor(path: string) {
    const db = new Database(path, { create: true, strict: true });
    try {
      db.run("PRAGMA busy_timeout = 5000");
      db.run("PRAGMA journal_mode = WAL");
      db.run("PRAGMA synchronous = FULL");
      db.run("PRAGMA foreign_keys = ON");
      const version = db
        .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
        .get();
      if (version === null || version.version > 1) {
        throw new Error("unsupported workflows database version");
      }
      db.transaction(() => db.run(SCHEMA)).immediate();
      this.db = db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  [Symbol.dispose](): void {
    this.db.close();
  }

  pin(run: Graph): void {
    this.db.run("INSERT OR IGNORE INTO plans VALUES (?,?)", [run.digest, JSON.stringify(run.plan)]);
  }

  create(run: Graph): void {
    this.db
      .transaction(() => {
        this.pin(run);
        this.db.run("INSERT INTO runs VALUES (?,1,?,?,?,0)", [
          run.id,
          run.digest,
          run.status,
          JSON.stringify(run),
        ]);
        this.#noteEnd(run);
      })
      .immediate();
  }

  /** When a run finished. It outlives the run, whose steps' keys are made of its ID, so no other run gets that ID. */
  #noteEnd(run: Graph): void {
    if (run.status !== "running") {
      this.db.run("INSERT OR IGNORE INTO endings VALUES (?,?)", [run.id, Date.now()]);
    }
  }

  /** The runs that finished at `at` or before and have nothing left to clean up. */
  finishedBy(at: number): string[] {
    return this.db
      .query<{ id: string }, [number]>(
        `SELECT id FROM runs JOIN endings ON run=id
         WHERE at<=? AND status<>'running' AND cleanup=0 ORDER BY runs.rowid`,
      )
      .all(at)
      .map(({ id }) => id);
  }

  /** Whether a run other than this one says anything of a path. */
  isNamedElsewhere(id: string, path: string): boolean {
    const text = JSON.stringify(path).slice(1, -1);
    return (
      this.db
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM runs WHERE id<>? AND instr(graph, ?)>0 LIMIT 1",
        )
        .get(id, text) !== null
    );
  }

  /** Whether a run had this ID and has been removed. */
  isRemoved(id: string): boolean {
    return (
      this.db
        .query<{ run: string }, [string]>(
          "SELECT run FROM endings WHERE run=? AND run NOT IN (SELECT id FROM runs)",
        )
        .get(id) !== null
    );
  }

  /** Removes a run, what was read for it, and the plans that no run left was ever on. */
  remove(id: string): void {
    this.db
      .transaction(() => {
        for (const part of PARTS) {
          this.db.run(`DELETE FROM ${part} WHERE run=?`, [id]);
        }
        this.db.run("DELETE FROM runs WHERE id=?", [id]);
        // A graph names the plan it is on, and every plan it was migrated from.
        this.db.run(
          "DELETE FROM plans WHERE NOT EXISTS (SELECT 1 FROM runs WHERE instr(runs.graph, plans.digest)>0)",
        );
      })
      .immediate();
  }

  scheduled(): string[] {
    return this.db
      .query<{ id: string }, []>("SELECT id FROM runs WHERE status='running' OR cleanup=1 ORDER BY rowid")
      .all()
      .map(({ id }) => id);
  }

  list(): Summary[] {
    return this.db.query<Summary, []>("SELECT id,status,revision,digest FROM runs ORDER BY rowid").all();
  }

  read(id: string): Graph {
    const row = this.db.query<{ graph: string }, [string]>("SELECT graph FROM runs WHERE id=?").get(id);
    if (row === null) {
      throw new Error("unknown workflow run");
    }
    return JSON.parse(row.graph);
  }

  update(id: string, apply: Apply): Graph {
    const run = this.db.transaction(() => {
      const current = this.read(id);
      const before = current.digest;
      apply(current);
      if (current.digest !== before) {
        this.pin(current);
      }
      this.db.run(
        `UPDATE runs SET revision=revision+1,digest=?,status=?,graph=?,
        cleanup=? WHERE id=?`,
        [
          current.digest,
          current.status,
          JSON.stringify(current),
          Number(current.effects.some((e) => e.cleanup === "required")),
          id,
        ],
      );
      this.#noteEnd(current);
      return current;
    });
    const result = run.immediate();
    if (!this.db.inTransaction) {
      this.changes.dispatchEvent(new Event(id));
    }
    return result;
  }

  cursor(run: string, source: string): Checkpoint {
    return (
      this.db
        .query<Checkpoint, [string, string]>("SELECT seq, offset FROM cursors WHERE run=? AND source=?")
        .get(run, source) ?? { seq: 0, offset: 0 }
    );
  }

  // Called inside the ingress transaction. Keep long streams out of the graph
  // rewritten on each frame; only an explicit plan read freezes a copy.
  project(run: string, effect: string, event: Output, seq: number): void {
    this.db.run("INSERT INTO pipe_events VALUES(?,?,?,?)", [run, effect, seq, JSON.stringify(event)]);
  }

  /** What the workflow's own program made of one frame, after what the pipe itself said in it. */
  derive(run: string, effect: string, derived: { events: readonly Output[]; seq: number }): void {
    for (const [place, event] of derived.events.entries()) {
      this.db.run("INSERT INTO derived_events VALUES(?,?,?,?,?)", [
        run,
        effect,
        derived.seq,
        place,
        JSON.stringify(event),
      ]);
    }
  }

  events(run: string, effect: string): Output[] {
    return this.db
      .query<{ event: string }, [string, string, string, string]>(
        `SELECT event, seq, -1 AS place FROM pipe_events WHERE run=? AND effect=?
         UNION ALL SELECT event, seq, place FROM derived_events WHERE run=? AND effect=?
         ORDER BY seq, place`,
      )
      .all(run, effect, run, effect)
      .map(({ event }) => JSON.parse(event));
  }

  translatorState(run: string, source: string): Json {
    const row = this.db
      .query<{ state: string }, [string, string]>(
        "SELECT state FROM translator_states WHERE run=? AND source=?",
      )
      .get(run, source);
    if (row === null) {
      return null;
    }
    return JSON.parse(row.state);
  }

  ingest(
    id: string,
    frame: PipeStreamV2Frame,
    options: { offset: number; apply: Apply; reader?: string; state?: Json },
  ): boolean {
    const { seq } = frame;
    const source = options.reader ?? frame.source;
    const applied = this.db
      .transaction(() => {
        const prior = this.cursor(id, source);
        // An external reader only retains its selected facts, not arbitrary
        // output or another owner's inputs. A digest still fences replay.
        let wire = JSON.stringify(frame);
        if (options.reader !== undefined) {
          wire = Bun.CryptoHasher.hash("sha256", wire, "hex");
        }
        if (seq <= prior.seq) {
          const old = this.db
            .query<{ frame: string }, [string, string, number]>(
              "SELECT frame FROM pipe_facts WHERE run=? AND source=? AND seq=?",
            )
            .get(id, source, seq);
          if (old?.frame !== wire) {
            throw new Error("conflicting journal replay");
          }
          return false;
        }
        if (seq !== prior.seq + 1 || options.offset <= prior.offset) {
          throw new Error("non-contiguous journal ingress");
        }
        this.db.run("INSERT INTO pipe_facts VALUES(?,?,?,?)", [id, source, seq, wire]);
        this.update(id, options.apply);
        this.db.run("INSERT OR REPLACE INTO cursors VALUES (?,?,?,?)", [id, source, seq, options.offset]);
        if (options.state !== undefined) {
          const state = JSON.stringify(options.state);
          this.db.run("INSERT OR REPLACE INTO translator_states VALUES (?,?,?)", [id, source, state]);
        }
        return true;
      })
      .immediate();
    if (applied) {
      this.changes.dispatchEvent(new Event(id));
    }
    return applied;
  }
}

export { WorkflowStore };
