import { expect, test } from "bun:test";
import { ingest, read, receipt, rule, subscription } from "./_signal-credit.ts";
import { MemorySignalStore } from "./signal-store.memory.ts";
import { SqliteSignalStore } from "./signal-store.sqlite.ts";
import type { ReactionTapDelta, SignalChange, SignalStore } from "./signals.types.ts";

const third = 3;
const fourth = 4;
const conflict: ReactionTapDelta = {
  ...receipt(2, {}, []),
  fields: {
    "input.kind": "receipt",
    event: rule.on,
    issuer: rule.issuer,
    suite: rule.suite,
    subject: "document-2",
    operation: "change-2",
    version: 1,
    split: "train",
  },
  affectedLabels: [rule.label],
};

const expected: readonly { kind: string; sign: number; reason?: string }[] = [
  { kind: "allocation", sign: -1 },
  { kind: "label", sign: -1 },
  { kind: "exclusion", sign: 1, reason: "disputed" },
];

interface Withdrawal {
  primary: readonly SignalChange[];
  mirror: readonly SignalChange[];
  cursor: ReturnType<SignalStore["cursor"]>;
}

function withdraw(store: SignalStore): Withdrawal {
  const peer = { ...subscription, subscriber: "mirror" };
  store.register(peer);
  store.ingestPage(peer, { acknowledged: 0, head: 1, through: 1, deltas: [receipt(1, {})] });
  const before = read(store);
  const mirror = store.page({ ...peer, after: 0, limit: 32 });
  ingest(store, conflict, { ...conflict, cursor: third }, receipt(fourth, {}));
  return {
    primary: read(store, before.through).changes,
    mirror: store.page({ ...peer, after: mirror.through, limit: 32 }).changes,
    cursor: store.cursor(peer),
  };
}

test("a practice correction withdraws each active projection once without advancing its feed", () => {
  const store = new MemorySignalStore();
  store.register(subscription);
  ingest(store, receipt(1, {}));
  expect(withdraw(store)).toMatchObject({ primary: expected, mirror: expected, cursor: 1 });
});

test("a counter-report seen first prevents credit and survives replay", () => {
  const store = new MemorySignalStore();
  store.register(subscription);
  ingest(
    store,
    { ...receipt(1, {}), restriction: "restricted-report" },
    { ...receipt(2, {}), affectedLabels: [rule.label] },
    receipt(third, {}),
  );
  expect(read(store).changes).toMatchObject([
    { kind: "exclusion", rule: rule.label, reason: "restricted-report", subject: "", operation: "" },
    { kind: "exclusion", rule: "regression@1", reason: "restricted-report", subject: "", operation: "" },
    { kind: "exclusion", reason: "disputed", sign: 1 },
  ]);
});

test("a reopened subscriber persists exactly one withdrawal per view across replay", () => {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-dispute.XXXXXX"]).stdout.toString().trim();
  if (!directory) {
    throw new Error("Missing temporary directory");
  }
  const path = `${directory}/ledger.sqlite`;
  try {
    {
      using store = new SqliteSignalStore(path);
      store.register(subscription);
      ingest(store, receipt(1, {}));
    }
    let after = 0;
    {
      using store = new SqliteSignalStore(path);
      expect(withdraw(store)).toMatchObject({ primary: expected, mirror: expected, cursor: 1 });
      after = read(store).through;
    }
    using reopened = new SqliteSignalStore(path);
    ingest(reopened, { ...conflict, cursor: fourth + 1 });
    expect(read(reopened, after).changes).toEqual([]);
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", directory]);
  }
});
