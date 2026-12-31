import type { ChildResult } from "../../run/child-result.types.ts";
import { settleEscrow } from "./link-escrow.sqlite.ts";
import { decode, finalLinkState, type Link, open, type Row } from "./link-state.sqlite.ts";
import { readSubprogramEscrowUsage } from "./subprogram-schema.sqlite.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

type Database = WorkflowStore["db"];

function consumedOwnActions(db: Database, run: string): number {
  const row = db
    .query<{ total: number }, [string]>(
      `SELECT count(*) AS total FROM reaction_entries
       WHERE run=? AND (
         (json_extract(entry,'$.cut.phase')='committed'
           AND json_extract(entry,'$.cut.cause')=seq
           AND json_extract(entry,'$.cut.request') IS NOT NULL)
         OR
         (json_extract(entry,'$.cut.phase')='answered'
           AND json_extract(entry,'$.cut.cause')=seq
           AND json_extract(entry,'$.cut.forbidden') IS NOT NULL)
       )`,
    )
    .get(run);
  return row?.total ?? 0;
}

function listLinksForParent(db: Database, parentId: string): Link[] {
  return db
    .query<Row, [string]>("SELECT * FROM extension_links WHERE id=? ORDER BY rowid")
    .all(parentId)
    .map(decode);
}

function consumedRunActions(db: Database, run: string): number {
  const own = consumedOwnActions(db, run);
  const childActions = listLinksForParent(db, run).reduce(
    (sum, childLink) => sum + childLink.escrow.actions,
    0,
  );
  const subActions = readSubprogramEscrowUsage(db, run).escrows.reduce((sum, sub) => sum + sub.actions, 0);
  return own + childActions + subActions;
}

function consumedLinkActions(db: Database, link: Link): number {
  if (link.batch === undefined) {
    return consumedRunActions(db, link.child);
  }
  const hasBatches =
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='batch_items'").get() !== null;
  if (!hasBatches) {
    return link.escrow.actions;
  }
  const slots = db
    .query<{ run: string }, [string]>("SELECT run FROM batch_items WHERE client=?")
    .all(link.child);
  return slots.reduce((sum, slot) => sum + consumedRunActions(db, slot.run), 0);
}

function settleLinkRow(
  db: Database,
  link: Link,
  options: {
    readonly result: ChildResult;
    readonly isClean: boolean;
  },
): void {
  const state = finalLinkState(options.result.status);
  const { isClean } = options;
  const nextEscrow = settleEscrow(link.escrow, {
    isClean,
    ...(isClean && { consumedActions: consumedLinkActions(db, link) }),
  });
  const changed = db.run(
    `UPDATE extension_links SET pin=json_set(pin,'$.result',json(?),'$.escrow',json(?)),state=?
     WHERE child=? AND state=? AND epoch=? AND ${open}`,
    [JSON.stringify(options.result), JSON.stringify(nextEscrow), state, link.child, link.state, link.epoch],
  );
  if (!changed.changes) {
    throw new Error("Stale child settlement");
  }
}

export { settleLinkRow };
