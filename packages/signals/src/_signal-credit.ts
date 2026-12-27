import type { Rule } from "./signal-rules.policy.ts";
import type {
  AllocationPage,
  ReactionTapDelta,
  ScalarMap,
  SignalRecipient,
  SignalStore,
  SignalSubscription,
  TapDelta,
} from "./signals.types.ts";

const rule: Rule = {
  on: "inspection.finished",
  issuer: "inspector",
  suite: "format@1",
  translate: { good: "pass", bad: "fail" },
  label: "inspection@1",
  values: { pass: 1, fail: 0 },
  credit: { via: "operation.decision", role: "editor", policy: "isolated@1" },
};
const delayed: Rule = {
  ...rule,
  on: "followup.finished",
  issuer: "auditor",
  suite: "repeat@1",
  label: "regression@1",
  translate: { repeated: "regressed" },
  values: { regressed: -1 },
};
const address = { run: "run", subscriber: "learning", revision: 1 };
// A producer publishes a JSON binding; the subscriber must be able to replay it without the producer.
function binding(signals: readonly Rule[] = [rule, delayed]): SignalSubscription {
  const producer = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `import { bindSignals } from "@seatd/signals";
      const declaration = await Bun.stdin.json();
      console.log(JSON.stringify(bindSignals(declaration)));`,
    ],
    cwd: import.meta.dir,
    stdin: new TextEncoder().encode(JSON.stringify({ ...address, retention: 128, signals })),
  });
  if (!producer.success) {
    throw new Error(producer.stderr.toString());
  }
  return JSON.parse(producer.stdout.toString());
}
const subscription: SignalSubscription = binding();
const winner = { id: "d2", actor: "editor", mode: "model", role: "editor", checkpoint: "release-2" };
const contributor: SignalRecipient = { ...winner, id: "d3", checkpoint: "release-3" };
function receipt(
  cursor: number,
  fields: ScalarMap,
  causality: readonly SignalRecipient[] = [winner],
): ReactionTapDelta {
  return {
    source: "reaction",
    seq: cursor,
    cursor,
    sign: 1,
    fields: {
      "input.kind": "receipt",
      operation: "change-2",
      action: rule.on,
      version: 1,
      subject: "document-2",
      suite: rule.suite,
      issuer: rule.issuer,
      code: "good",
      split: "train",
      "receipt.fields.applied": "bytes",
      "receipt.fields.proposed": "bytes",
      "receipt.fields.baselineClean": true,
      "receipt.fields.unassisted": true,
      "receipt.fields.completeContributors": true,
      ...fields,
    },
    causality,
  };
}

function ingest(store: SignalStore, ...deltas: TapDelta[]): void {
  const through = Math.max(...deltas.map((delta) => delta.cursor));
  store.ingestPage(address, { acknowledged: 0, head: through, through, deltas });
}

function read(store: SignalStore, after = 0): AllocationPage {
  return store.page({ ...address, after, limit: 32 });
}

export { binding, contributor, delayed, ingest, read, receipt, rule, subscription, winner };
