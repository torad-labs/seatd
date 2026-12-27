import { type Checkpoint, Examiner } from "../../../examples/programs/curriculum-examiner.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";

type Proof = Parameters<Examiner["admit"]>[1];

interface Publication {
  candidate: Checkpoint;
  proof: Proof;
}

/** Reopen an examiner-owned chain for each admission. The publisher has no write handle. */
class Lineage {
  private readonly path: string;
  private readonly run: string;

  constructor(sealed: string, run: string) {
    this.path = `${sealed}/lineage.sqlite`;
    this.run = run;
  }

  begin(origin: Checkpoint, seed: Checkpoint): void {
    using ledger = new WorkflowStore(this.path);
    ledger.db.run("CREATE TABLE IF NOT EXISTS origins (id TEXT PRIMARY KEY, root TEXT, seed TEXT)");
    ledger.db.run(
      "CREATE TABLE IF NOT EXISTS issued (id TEXT, generation INTEGER, record TEXT, PRIMARY KEY(id,generation))",
    );
    ledger.db.run("INSERT INTO origins VALUES (?,?,?)", [
      this.run,
      JSON.stringify(origin),
      JSON.stringify(seed),
    ]);
  }

  read(generation: number): Checkpoint {
    using ledger = new WorkflowStore(this.path);
    const saved = ledger.db
      .query<{ record: string }, [string, number]>("SELECT record FROM issued WHERE id=? AND generation=?")
      .get(this.run, generation);
    if (!saved) {
      throw new Error("No admitted checkpoint");
    }
    const record: Publication = JSON.parse(saved.record);
    return record.candidate;
  }

  admit(candidate: Checkpoint, proof: Proof): boolean {
    using ledger = new WorkflowStore(this.path);
    return ledger.db
      .transaction(() => {
        const initial = ledger.db
          .query<{ root: string; seed: string }, [string]>("SELECT root,seed FROM origins WHERE id=?")
          .get(this.run);
        if (!initial) {
          throw new Error("No independently recorded origin");
        }
        const examiner = new Examiner(JSON.parse(initial.seed), JSON.parse(initial.root));
        const chain = ledger.db
          .query<{ record: string }, [string]>("SELECT record FROM issued WHERE id=? ORDER BY generation")
          .all(this.run);
        for (const { record } of chain) {
          const saved: Publication = JSON.parse(record);
          if (!examiner.admit(saved.candidate, saved.proof)) {
            throw new Error("Invalid persisted publication");
          }
        }
        if (!examiner.admit(candidate, proof)) {
          return false;
        }
        ledger.db.run("INSERT INTO issued VALUES (?,?,?)", [
          this.run,
          candidate.artifact.generation,
          JSON.stringify({ candidate, proof }),
        ]);
        return true;
      })
      .immediate();
  }
}

export { Lineage };
