import { Database } from "bun:sqlite";
import { ConsumptionLedger } from "./signal-consumption.sqlite.ts";
import { extractReceiptFact, projectPageOperations, type ReceiptFact } from "./signal-evaluator.policy.ts";
import { SignalExports } from "./signal-export.sqlite.ts";
import {
  applyProfiles,
  applyReceipt,
  collectGaps,
  readReceipt,
  recordAnnotation,
  SCHEMA,
} from "./signal-ledger.sqlite.ts";
import { channelContractDigest, readIntegerIn } from "./signal-rules.policy.ts";
import type {
  AllocationPage,
  AllocationQuery,
  AnnotationTapDelta,
  SignalChange,
  SignalStore,
  SignalSubscription,
  SubscriptionAddress,
  TapDelta,
  TapDeltaPage,
} from "./signals.types.ts";

const MAX_PAGE = 64;

interface ViewRow {
  view: number;
  config: string;
  tapCursor: number;
  tapAcknowledged: number;
  head: number;
  delivered: number;
}

class SqliteSignalStore implements SignalStore, Disposable {
  readonly consumption: ConsumptionLedger;
  readonly exports: SignalExports;
  private readonly db: Database;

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
        throw new Error("Unsupported signals database version");
      }
      db.transaction(() => db.run(SCHEMA)).immediate();
      this.consumption = new ConsumptionLedger(db);
      this.exports = new SignalExports(db);
      this.db = db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  [Symbol.dispose](): void {
    this.db.close();
  }

  register(subscription: SignalSubscription): void {
    const wire = JSON.stringify(subscription);
    this.db
      .transaction(() => {
        const existing = this.lookupView(subscription);
        if (existing) {
          if (existing.config !== wire) {
            throw new Error("Signal subscription revision already pinned");
          }
          return;
        }
        this.pinContracts(subscription);
        const inserted = this.db.run(
          "INSERT INTO signal_subscriptions(run,subscriber,revision,config) VALUES (?,?,?,?)",
          [subscription.run, subscription.subscriber, subscription.revision, wire],
        );
        const viewId = Number(inserted.lastInsertRowid);
        for (const rule of subscription.signals) {
          if (rule.required) {
            this.db.run("INSERT OR IGNORE INTO signal_required VALUES (?,?,'')", [viewId, rule.id]);
          }
        }
      })
      .immediate();
  }

  cursor(address: SubscriptionAddress): number {
    return this.requireView(address).tapCursor;
  }

  acknowledged(address: SubscriptionAddress): number {
    return this.requireView(address).tapAcknowledged;
  }

  markAcknowledged(address: SubscriptionAddress, through: number): void {
    this.db
      .transaction(() => {
        const row = this.requireView(address);
        const next = readIntegerIn(through, row.tapAcknowledged, row.tapCursor);
        this.db.run("UPDATE signal_subscriptions SET tap_acknowledged=? WHERE view=?", [next, row.view]);
      })
      .immediate();
  }

  ingestPage(address: SubscriptionAddress, page: TapDeltaPage): void {
    this.db
      .transaction(() => {
        const row = this.requireView(address);
        const subscription: SignalSubscription = JSON.parse(row.config);
        const ingested = this.storeDeltas(row, subscription, page);
        let { head } = ingested;
        for (const receipt of ingested.dirtyReceipts) {
          head = applyReceipt(this.db, row.view, { subscription, receipt, head });
        }
        for (const note of ingested.dirtyNotes) {
          const receipt = readReceipt(this.db, row.view, note.operation);
          if (receipt) {
            head = applyReceipt(this.db, row.view, { subscription, receipt, note, head });
          }
        }
        this.db.run("UPDATE signal_subscriptions SET tap_cursor=?, head=? WHERE view=?", [
          ingested.tapCursor,
          head,
          row.view,
        ]);
      })
      .immediate();
  }

  page(query: AllocationQuery): AllocationPage {
    return this.db
      .transaction(() => {
        const row = this.requireView(query);
        const subscription: SignalSubscription = JSON.parse(row.config);
        const after = readIntegerIn(query.after, 0, row.delivered);
        const limit = readIntegerIn(query.limit, 1, MAX_PAGE);
        const gaps = collectGaps(this.db, row.view, limit);
        const isReady = gaps.length === 0;
        const unsupported = this.db
          .query<{ rule: string; operation: string }, [number, number]>(
            `SELECT json_extract(record,'$.rule') AS rule,json_extract(record,'$.operation') AS operation
             FROM signal_members
             WHERE view=? AND kind='exclusion' AND json_extract(record,'$.reason')='unsupported-evidence'
             ORDER BY id LIMIT ?`,
          )
          .all(row.view, limit);
        for (const entry of unsupported) {
          gaps.push({ rule: entry.rule, operation: entry.operation, reason: "unsupported-evidence" });
        }
        const start = Math.max(after, row.head - subscription.retention);
        if (start > after) {
          gaps.push({ reason: "expired", through: start });
        }
        const through = Math.min(row.head, start + limit);
        this.db.run("UPDATE signal_subscriptions SET delivered=? WHERE view=?", [
          Math.max(row.delivered, through),
          row.view,
        ]);
        this.db.run("DELETE FROM signal_changes WHERE view=? AND cursor<=?", [
          row.view,
          row.head - subscription.retention,
        ]);
        const rows = this.db
          .query<{ cursor: number; sign: 1 | -1; record: string }, [number, number, number]>(
            "SELECT cursor,sign,record FROM signal_changes WHERE view=? AND cursor>? AND cursor<=? ORDER BY cursor",
          )
          .all(row.view, start, through);
        const changes: SignalChange[] = rows.map(({ cursor, sign, record }) => ({
          cursor,
          sign,
          ...JSON.parse(record),
        }));
        return projectPageOperations(subscription, {
          isReady,
          through,
          head: row.head,
          changes,
          gaps,
        });
      })
      .immediate();
  }

  private pinContracts(subscription: SignalSubscription): void {
    for (const rule of subscription.signals) {
      const definition = channelContractDigest(rule);
      this.db.run("INSERT OR IGNORE INTO signal_contracts VALUES (?,?,?)", [
        subscription.run,
        rule.id,
        definition,
      ]);
      const matched = this.db
        .query("SELECT 1 FROM signal_contracts WHERE run=? AND channel=? AND definition=?")
        .get(subscription.run, rule.id, definition);
      if (!matched) {
        throw new Error("Conflicting signal channel; use a new channel identity");
      }
    }
  }

  private storeDirect(
    viewId: number,
    delta: TapDelta,
    dirtyReceipts: ReceiptFact[],
    dirtyNotes: AnnotationTapDelta[],
  ): void {
    if (delta.source === "reaction") {
      const receipt = extractReceiptFact(delta);
      if (receipt) {
        // Nothing reads has_raw_operation, but schema version 1 has the column and it takes no null.
        this.db.run(
          `INSERT OR REPLACE INTO signal_receipts
               (view,operation,seq,action,version,application_digest,has_raw_operation,fields)
               VALUES (?,?,?,?,?,?,0,?)`,
          [
            viewId,
            receipt.operation,
            delta.seq,
            receipt.action,
            receipt.version,
            receipt.applicationDigest,
            JSON.stringify(receipt.fields),
          ],
        );
        dirtyReceipts.push(receipt);
      }
    } else {
      recordAnnotation(this.db, viewId, delta);
      dirtyNotes.push(delta);
    }
  }

  private storeDeltas(
    row: ViewRow,
    subscription: SignalSubscription,
    page: TapDeltaPage,
  ): { head: number; tapCursor: number; dirtyReceipts: ReceiptFact[]; dirtyNotes: AnnotationTapDelta[] } {
    const viewId = row.view;
    let { tapCursor, head } = row;
    if (page.gap && page.gap.through > tapCursor) {
      this.db.run("INSERT OR IGNORE INTO signal_feed_gaps VALUES (?,?,?)", [
        viewId,
        Math.max(page.gap.from, tapCursor + 1),
        page.gap.through,
      ]);
    }
    const dirtyReceipts: ReceiptFact[] = [];
    const dirtyNotes: AnnotationTapDelta[] = [];
    const hasDirect = subscription.signals.some((rule) => !rule.profile);
    for (const delta of page.deltas) {
      if (delta.cursor > tapCursor) {
        head = applyProfiles(this.db, viewId, { subscription, delta, head });
        tapCursor = delta.cursor;
        if (hasDirect) {
          this.storeDirect(viewId, delta, dirtyReceipts, dirtyNotes);
        }
      }
    }
    if (page.through > tapCursor) {
      tapCursor = page.through;
    }
    return { head, tapCursor, dirtyReceipts, dirtyNotes };
  }

  private lookupView(address: SubscriptionAddress): ViewRow | null {
    return this.db
      .query<ViewRow, [string, string, number]>(
        `SELECT view,config,tap_cursor AS tapCursor,tap_acknowledged AS tapAcknowledged,head,delivered
         FROM signal_subscriptions WHERE run=? AND subscriber=? AND revision=?`,
      )
      .get(address.run, address.subscriber, address.revision);
  }

  private requireView(address: SubscriptionAddress): ViewRow {
    const row = this.lookupView(address);
    if (!row) {
      throw new Error("Signal subscription not registered");
    }
    return row;
  }
}

export type {
  Consumption,
  NativeSample,
  SampleDelivery,
  ScheduledUse,
  TrainerReceipt,
  UseSchedule,
} from "./signal-consumption.sqlite.ts";
export type { OfflineView, Publication, Withdrawal } from "./signal-export.sqlite.ts";
export type { NativeGrant } from "./signal-export-samples.sqlite.ts";
export { SqliteSignalStore };
