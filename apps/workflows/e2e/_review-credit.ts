import type { SqliteSignalStore } from "@seatd/signals/sqlite";
import { observeProgram } from "@seatd/signals/subscriber";
import type { SignalChange, SignalSubscription } from "@seatd/signals/types";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import type { History } from "../src/run/reactions.policy.ts";
import { read } from "./_review-repository.ts";

type Award = Extract<SignalChange, { kind: "allocation" }>;

function publish(store: SqliteSignalStore, subscription: SignalSubscription, award: Award): string {
  const result = store.exports.publish(subscription, {
    consumer: "reviewer",
    purpose: "outcome",
    split: "train",
    revoked: false,
    run: subscription.run,
    allocation: award.id,
    operation: award.operation,
    subject: award.subject,
    version: award.version,
    decision: award.recipient.id,
    checkpoint: award.recipient.checkpoint,
  });
  if (result.status !== "pending") {
    throw new Error("Missing review publication");
  }
  store.exports.acknowledge("reviewer", result.delivery, "received");
  return result.delivery;
}

function appliedReviews(history: History): readonly string[] {
  return history.entries.flatMap(({ input }) => {
    if (input.kind === "receipt" && input.receipt.outcome === "Edited") {
      return [input.receipt.request.operation];
    }
    return [];
  });
}

interface SeriesEvidence {
  edits: readonly string[];
  outcomes: string[];
  grades: Award[];
  audits: Award[];
  correction: readonly SignalChange[];
  original: string;
  delivery: string;
  pending: readonly { delivery: string; allocation: string }[];
  duplicates: readonly SignalChange[];
}

async function disputeMigration(daemon: PlainDaemon, id: string, history: History): Promise<string[]> {
  const { host } = daemon;
  const receipts = history.entries.flatMap(({ input }) => {
    if (input.kind === "receipt") {
      return [input.receipt];
    }
    return [];
  });
  const [, migration] = receipts.filter((receipt) => receipt.outcome === "Report");
  if (
    migration?.fields?.code !== "valid" ||
    typeof migration.fields.subject !== "string" ||
    typeof migration.fields.suite !== "string"
  ) {
    throw new Error("Expected the second revision to pass the developer suite");
  }
  // The late review adds an access check to the original suite. Inspect the
  // exact published tree, not the already repaired tip of the repository.
  const routes = read(`${daemon.place.home}/${id}`, migration.fields.subject);
  const destination = routes["/account"];
  if (destination !== "/settings" || routes[destination] === "/signin") {
    throw new Error("The independent reviewer did not reproduce the public redirect");
  }
  await host.programs.annotate({
    id,
    record: {
      operation: migration.request.operation,
      version: migration.request.inputVersion,
      key: migration.fields.subject,
      kind: migration.outcome,
      fields: { suite: migration.fields.suite, code: "broken" },
    },
  });
  return receipts.map(({ outcome }) => outcome);
}

// Only assertions inspect the operation trace. Every allocation, including
// both shares, is produced by the deployed profiles and their consumer.
async function collectSeries(
  daemon: PlainDaemon,
  store: SqliteSignalStore,
  id: string,
): Promise<SeriesEvidence> {
  const { host } = daemon;
  const { history }: { history: History } = JSON.parse(JSON.stringify(await host.programs.show({ id })));
  const { reader, subscriptions: views, refresh } = await observeProgram(host.programs, id, store);
  const review = views.find((view) => view.subscriber === "binding-fixture");
  const audit = views.find((view) => view.subscriber === "binding-audit");
  if (!(review && audit)) {
    throw new Error("The exercise is missing a declared evidence channel");
  }
  const page = reader.allocations({ ...review, after: 0, limit: 32 });
  const related = reader.allocations({ ...audit, after: 0, limit: 32 });
  const grades = page.changes.filter((row) => row.kind === "allocation");
  const audits = related.changes.filter((row) => row.kind === "allocation");
  const [, second] = grades;
  if (!second) {
    throw new Error("Missing migration verdict");
  }
  const delivery = publish(store, review, second);
  const outcomes = await disputeMigration(daemon, id, history);
  await refresh();
  const amended = reader.allocations({ ...review, after: page.through, limit: 32 });
  await refresh();
  return {
    edits: appliedReviews(history),
    outcomes,
    grades,
    audits,
    correction: amended.changes,
    original: second.id,
    delivery,
    pending: store.exports.withdrawals("reviewer"),
    duplicates: [
      ...reader.allocations({ ...review, after: amended.through, limit: 32 }).changes,
      ...reader.allocations({ ...audit, after: related.through, limit: 32 }).changes,
    ],
  };
}

export { collectSeries };
