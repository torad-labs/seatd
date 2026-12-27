import type { SeatdClient } from "@seatd/client/seatd-client";
import { attachSignals, bindSignals, type Rule } from "@seatd/signals";
import { MemorySignalStore } from "@seatd/signals/memory";
import { SignalSubscriber } from "@seatd/signals/subscriber";
import type {
  AllocationPage,
  SignalSubscription,
  TapAckRequest,
  TapDeltaPage,
  TapDeltaRequest,
  TapDeltaSource,
} from "@seatd/signals/types";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import type { TapProfile } from "../src/adapters/sqlite/tap-fields.sqlite.ts";
import { Taps } from "../src/adapters/sqlite/taps.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import type { History } from "../src/run/reactions.policy.ts";

const PAGE = 64;
const address = { run: "repair", subscriber: "checks", revision: 1 };

interface Decision {
  id: string;
  operation: string;
  seq: number;
}

function decisions({ entries }: History): Decision[] {
  return entries.flatMap(({ seq, cut }) => {
    if (cut.phase !== "committed" || cut.choice?.revision !== seq || !cut.request) {
      return [];
    }
    const { decision, revision } = cut.choice;
    return [{ id: `${decision}:${revision}`, operation: cut.request.operation, seq }];
  });
}

function binding(first: string, second: string): SignalSubscription {
  const isolated = { via: "operation.decision", role: "editor", policy: "isolated@1" } as const;
  const patchChecks: readonly Rule[] = [
    {
      on: "build.finished",
      issuer: "workspace",
      suite: "compile@1",
      translate: Object.fromEntries([
        ["OK", "pass"],
        ["TYPE_ERROR", "fail"],
      ]),
      label: "build@1",
      values: { pass: 1, fail: 0 },
      credit: isolated,
    },
    {
      on: "regression.checked",
      issuer: "workspace",
      suite: "repro@1",
      translate: Object.fromEntries([["REPRODUCED", "regressed"]]),
      label: "regression@1",
      values: { regressed: -1 },
      credit: isolated,
    },
    {
      on: "comparison.checked",
      issuer: "workspace",
      suite: "pair@1",
      translate: Object.fromEntries([["MATCH", "equivalent"]]),
      label: "agreement@1",
      values: { equivalent: 1 },
      credit: { ...isolated, policy: "weighted@1", weights: { [first]: 1, [second]: 3 } },
    },
  ];
  return bindSignals({ ...address, retention: PAGE, signals: patchChecks });
}

function grant({ subscriber, revision, fields, retention }: SignalSubscription): TapProfile {
  return { id: subscriber, revision, reader: "analyst", fields: [...fields], retention };
}

async function project(
  host: SeatdClient,
  subscription: SignalSubscription,
): Promise<{ page: AllocationPage; repeated: AllocationPage }> {
  const { run: id } = subscription;
  const source: TapDeltaSource = {
    async deltas({ subscriber, revision, after, limit }: TapDeltaRequest): Promise<TapDeltaPage> {
      const page = await host.programs.call("deltas", { id, subscriber, revision, after, limit });
      return JSON.parse(JSON.stringify(page));
    },
    async ack({ subscriber, revision, through }: TapAckRequest): Promise<{ readonly acknowledged: number }> {
      const ack = await host.programs.ack({ id, subscriber, revision, through });
      return JSON.parse(JSON.stringify(ack));
    },
  };
  await attachSignals(host.programs, subscription, "analyst");
  const reader = new SignalSubscriber(source, new MemorySignalStore(), { pageLimit: 2 });
  reader.register(subscription);
  await reader.catchUp(address);
  const page = reader.allocations({ ...address, after: 0, limit: PAGE });
  await reader.catchUp(address);
  const repeated = reader.allocations({ ...address, after: page.through, limit: PAGE });
  return { page, repeated };
}

// Reuse the actual admission, clock, dispatch and application identities. Independent
// launches would have different IDs even with exactly the same business inputs.
function reproduce(history: History, fault?: SignalSubscription): { failures: number; bytes: string } {
  using store = new WorkflowStore(":memory:");
  const journal = reactions(store);
  const { run: id, subscriber, revision } = address;
  journal.admit(history.admission, history.started);
  let taps: Taps | undefined;
  if (fault) {
    taps = new Taps(store);
    taps.submit({ id, action: "subscribe", profile: { ...grant(fault) } }, "host");
    taps.submit({ id, action: "revoke", subscriber, revision }, "host");
  }
  let failures = 0;
  for (const { seq, input, at } of history.entries) {
    journal.commit(id, seq - 1, { input, at });
    if (taps && input.kind === "receipt") {
      try {
        taps.submit({ id, action: "deltas", subscriber, revision, after: 0, limit: PAGE }, "host");
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "Observation unavailable") {
          throw error;
        }
        failures += 1;
      }
    }
  }
  return { failures, bytes: JSON.stringify(journal.history(id).entries) };
}

export { address, binding, decisions, project, reproduce };
