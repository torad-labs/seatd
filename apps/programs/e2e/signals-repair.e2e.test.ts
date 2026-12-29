import { expect, test } from "bun:test";
import { parseSignalSubscription } from "@seatd/signals";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import { SignalSubscriber } from "@seatd/signals/subscriber";
import type { AllocationPage } from "@seatd/signals/types";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { writer } from "./_batch.ts";
import { accepted, LIMIT_MS } from "./_observer.ts";
import { control, layer2SchemaMatches, setup, signalsDbPath, tapSource } from "./_signals.ts";
import {
  brokenTapSource,
  EDITOR_ROLE,
  REPAIR_PROFILE,
  REPAIR_SIGNALS,
  runGitRepair,
} from "./_signals-repair.ts";

function subscriptionFor(run: string): ReturnType<typeof parseSignalSubscription> {
  return parseSignalSubscription({
    run,
    subscriber: REPAIR_PROFILE.id,
    revision: REPAIR_PROFILE.revision,
    fields: REPAIR_PROFILE.fields,
    retention: REPAIR_PROFILE.retention,
    signals: REPAIR_SIGNALS,
  });
}

async function collectDelayedRegression(
  daemon: PlainDaemon,
  signalStore: SqliteSignalStore,
  firstEditOp: string,
): Promise<{
  readonly recipient: Record<string, string>;
  readonly attributed: AllocationPage;
  readonly retracted: AllocationPage;
}> {
  const recipient = { id: "d1:1", actor: EDITOR_ROLE, role: EDITOR_ROLE, checkpoint: "editor-v1" };
  await accepted(daemon, {
    action: "annotate",
    id: "git-active",
    record: { operation: firstEditOp, version: 1, key: "T1", kind: "edit", fields: recipient },
  });
  await accepted(daemon, {
    action: "annotate",
    id: "git-active",
    record: {
      operation: firstEditOp,
      version: 1,
      key: "T1",
      kind: "regression",
      fields: { regressed: true },
    },
  });
  const activeAddr = { run: "git-active", subscriber: REPAIR_PROFILE.id, revision: REPAIR_PROFILE.revision };
  const subscriber = new SignalSubscriber(tapSource(daemon, REPAIR_PROFILE.reader), signalStore);
  subscriber.register(subscriptionFor("git-active"));
  await subscriber.catchUp(activeAddr);
  const attributed = subscriber.allocations({ ...activeAddr, after: 0, limit: REPAIR_PROFILE.retention });
  await accepted(daemon, {
    action: "annotate",
    id: "git-active",
    record: {
      operation: firstEditOp,
      version: 1,
      key: "T1",
      kind: "regression",
      fields: { regressed: false },
    },
  });
  await subscriber.catchUp(activeAddr);
  const retracted = subscriber.allocations({
    ...activeAddr,
    after: attributed.through,
    limit: REPAIR_PROFILE.retention,
  });
  return { recipient, attributed, retracted };
}

test(
  "Gate 3: Git-repair workflow produces identical operational commits with @seatd/signals absent, active, and faulted while recovering delayed regression attribution and -1 retractions",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await setup(resources);
    using _host = writer(daemon.place.root);

    const absent = await runGitRepair(daemon, "git-absent");
    const active = await runGitRepair(daemon, "git-active");
    const faulted = await runGitRepair(daemon, "git-faulted");

    expect(control(active.history)).toEqual(control(absent.history));
    expect(control(faulted.history)).toEqual(control(absent.history));
    expect(active.history.entries.at(-1)?.cut).toMatchObject({ phase: "closed", disposition: "success" });

    await accepted(daemon, { action: "subscribe", id: "git-active", profile: REPAIR_PROFILE });
    await accepted(daemon, { action: "subscribe", id: "git-faulted", profile: REPAIR_PROFILE });

    using signalStore = new SqliteSignalStore(signalsDbPath(daemon));
    const faultedSub = new SignalSubscriber(brokenTapSource(), signalStore);
    const faultedAddr = {
      run: "git-faulted",
      subscriber: REPAIR_PROFILE.id,
      revision: REPAIR_PROFILE.revision,
    };
    faultedSub.register(subscriptionFor("git-faulted"));
    await expect(faultedSub.syncOnce(faultedAddr)).rejects.toThrow("Git repair subscriber fault");

    const firstEditOp = active.history.entries.find(
      (entry) => entry.input.kind === "receipt" && entry.input.receipt.request.action === "edit",
    )?.cut.request?.operation;
    if (firstEditOp === undefined) {
      throw new Error("Expected first edit operation");
    }
    const { recipient, attributed, retracted } = await collectDelayedRegression(
      daemon,
      signalStore,
      firstEditOp,
    );
    expect(attributed.changes.filter(({ kind }) => kind === "allocation")).toMatchObject([
      { sign: 1, kind: "allocation", rule: "regression", label: "regressed", value: -1, recipient },
    ]);
    expect(retracted.changes.filter(({ kind }) => kind === "allocation")).toMatchObject([
      { sign: -1, kind: "allocation", rule: "regression", label: "regressed", value: -1 },
    ]);
    expect(layer2SchemaMatches(daemon)).toEqual([]);
  },
  LIMIT_MS,
);
