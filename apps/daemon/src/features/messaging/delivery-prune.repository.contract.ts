import { expect, test } from "bun:test";
import { parseSeatId } from "#kernel/seat-id.ts";
import { type CreateRepository, confirmedOn, deliveryFor } from "./_delivery-contract-fixtures.ts";
import type { DeliveryRepository } from "./delivery.repository.ts";
import type { DeliveryStateKind, StoredDelivery } from "./delivery.types.ts";

const OLD = 1000;
const CUTOFF = 2000;
const RECENT = 2001;
const NO_LIMIT = 100;
/** How many of the four old messages the first step takes, which leaves the newest of them. */
const FIRST_STEP = 3;
const STATES: readonly DeliveryStateKind[] = [
  "queued",
  "actuating",
  "actuated",
  "confirmed",
  "unverifiable",
  "failed",
];

/** One row whose text no other row shares. */
function rowOf(messageId: string, change: Partial<StoredDelivery> = {}): StoredDelivery {
  return {
    ...deliveryFor(messageId, "builder-a", { enqueuedAt: OLD }),
    normalizedHash: `host: ${messageId}`,
    ...change,
  };
}

function storedAmong(repository: DeliveryRepository, rows: readonly StoredDelivery[]): readonly string[] {
  return rows.map((row) => row.messageId).filter((id) => repository.get(id) !== undefined);
}

/** What the outbox gives up of its past, and what it never does. */
export function definePruneTests(create: CreateRepository): void {
  test("only messages that were over by the cutoff are pruned, oldest first and a step at a time", () => {
    const repository = create();
    const old = STATES.map((state) => rowOf(state, { state }));
    const atCutoff = rowOf("at-cutoff", { state: "failed", updatedAt: CUTOFF });
    const recent = rowOf("recent", { state: "confirmed", updatedAt: RECENT });
    const rows = [recent, atCutoff, ...old];
    for (const row of rows) {
      repository.insert(row);
    }
    expect(repository.prune(CUTOFF, FIRST_STEP)).toBe(FIRST_STEP);
    expect(storedAmong(repository, rows)).toEqual(["recent", "at-cutoff", "queued", "actuating", "actuated"]);
    expect(repository.prune(CUTOFF, NO_LIMIT)).toBe(1);
    expect(repository.prune(CUTOFF, NO_LIMIT)).toBe(0);
    expect(storedAmong(repository, rows)).toEqual(["recent", "queued", "actuating", "actuated"]);
  });

  test("a message with an idempotency key of any kind stays, so its retry still answers its receipt", () => {
    const repository = create();
    const recipientEpisode = parseSeatId("seat_7");
    const over = { state: "confirmed", idempotencyKey: "task-1" } as const;
    const rows = [
      rowOf("by-name", over),
      rowOf("pinned", { ...over, recipientEpisode }),
      rowOf("named-run", { ...over, idempotencyKey: "task-2", recipientEpisode, isNamedKey: true }),
      rowOf("managed", { ...over, recipientEpisode, isManaged: true }),
    ];
    for (const row of rows) {
      repository.insert(row);
    }
    expect(repository.prune(CUTOFF, NO_LIMIT)).toBe(0);
    expect(storedAmong(repository, rows)).toEqual(["by-name", "pinned", "named-run", "managed"]);
  });

  test("a claim stays while a message with its text is not over, and goes once that one is", () => {
    const repository = create();
    const claimed = confirmedOn({ id: "claimed", path: "/t/a.jsonl", text: "host: ping", ordinal: 1 });
    const waiting = rowOf("waiting", { normalizedHash: "host: ping", updatedAt: RECENT });
    repository.insert(claimed);
    repository.insert(waiting);
    expect(repository.prune(CUTOFF, NO_LIMIT)).toBe(0);
    expect(repository.claimedOrdinals("/t/a.jsonl", "host: ping")).toEqual([1]);

    repository.update({ ...waiting, state: "confirmed", claim: { path: "/t/a.jsonl", ordinal: 2 } });
    expect(repository.prune(CUTOFF, NO_LIMIT)).toBe(1);
    expect(repository.claimedOrdinals("/t/a.jsonl", "host: ping")).toEqual([2]);
  });
}
