import { Database } from "bun:sqlite";
import type { Binding, Receipt, Request } from "../../run/reactions.policy.ts";
import type { Checker } from "../../run/reactions.service.ts";

function applications(path: string): number {
  using db = new Database(path, { readonly: true });
  return db.query<{ total: number }, []>("SELECT total FROM counter").get()?.total ?? 0;
}

/** The counter is the mutation, independent of the evidence available through lookup. */
function receiver(
  path: string,
  { binding, shouldLoseProof }: { binding: Binding; shouldLoseProof: boolean },
): Checker {
  using setup = new Database(path);
  setup.run(`CREATE TABLE IF NOT EXISTS counter(total INTEGER);
        CREATE TABLE IF NOT EXISTS proofs(run TEXT, operation TEXT, receipt TEXT, PRIMARY KEY(run,operation));`);
  function lookup(request: Request): Receipt | undefined {
    using db = new Database(path);
    const row = db
      .query<{ receipt: string }, [string, string]>("SELECT receipt FROM proofs WHERE run=? AND operation=?")
      .get(request.run, request.operation);
    if (!row) {
      return;
    }
    const receipt: Receipt = JSON.parse(row.receipt);
    if (JSON.stringify(receipt.request) !== JSON.stringify(request)) {
      throw new Error("Mutation key reused with changed request");
    }
    return receipt;
  }

  return {
    current: () => binding,
    lookup: (request: Request) => Promise.resolve(lookup(request)),
    send(request: Request): Promise<Receipt> {
      using db = new Database(path);

      db.transaction(() => {
        if (lookup(request)) {
          return;
        }
        db.run("INSERT INTO counter SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM counter)");
        db.run("UPDATE counter SET total=total+1");
        if (!shouldLoseProof) {
          const receipt: Receipt = { request, application: "inspection-1", outcome: "check.passed" };
          db.run("INSERT INTO proofs VALUES (?,?,?)", [
            request.run,
            request.operation,
            JSON.stringify(receipt),
          ]);
        }
      }).immediate();
      return Promise.reject(new Error("connection lost"));
    },
  };
}

export { applications, receiver };
