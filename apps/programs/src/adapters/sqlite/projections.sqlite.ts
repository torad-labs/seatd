import type { Cut } from "../../run/reactions.types.ts";
import { proofPositions } from "./proof-revisions.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

interface Snapshot {
  revision: number;
  cut: Cut;
}
type Cursors = ReturnType<typeof proofPositions> & {
  revision: number;
  projections: { consumer: string; through: number; lag: number }[];
};

const maxConsumers = 64;
const consumerName = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u;

function positions(db: WorkflowStore["db"], run: string, snapshot: Snapshot): Cursors {
  const { revision, cut } = snapshot;
  const projections = db
    .query<{ consumer: string; through: number }, [string]>(
      "SELECT consumer,through FROM reaction_projections WHERE run=? ORDER BY consumer",
    )
    .all(run)
    .map((row) => ({ ...row, lag: revision - row.through }));
  return { revision, projections, ...proofPositions(db, run, cut) };
}

/** A projection follows committed journal revisions, never the reducer's delivery cursor. */
function project(
  db: WorkflowStore["db"],
  run: string,
  read: () => Snapshot,
  cursor: { consumer: string; through: number },
): Cursors {
  const { consumer, through } = cursor;
  if (typeof consumer !== "string" || !consumerName.test(consumer) || !Number.isSafeInteger(through)) {
    throw new Error("Invalid projection cursor");
  }
  return db
    .transaction(() => {
      const { revision, projections } = positions(db, run, read());
      const prior = projections.find((row) => row.consumer === consumer);
      if (through < (prior?.through ?? 0) || through > revision) {
        throw new Error("Projection must advance within committed history");
      }
      if (!prior && projections.length >= maxConsumers) {
        throw new Error("Projection limit reached");
      }
      db.run(
        `INSERT INTO reaction_projections VALUES (?,?,?)
         ON CONFLICT(run,consumer) DO UPDATE SET through=excluded.through`,
        [run, consumer, through],
      );
      return positions(db, run, read());
    })
    .immediate();
}

export type { Cursors };
export { positions, project };
