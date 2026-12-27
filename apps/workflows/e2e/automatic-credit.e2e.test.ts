import { expect, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { bootPlainDaemon, type PlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import type { SignalSubscriber } from "@seatd/signals/subscriber";
import type { History } from "../src/run/reactions.policy.ts";
import { repair } from "./_automatic-credit-program.ts";
import { address, chooseAsEditor, decisions, project, reproduce, stripped } from "./_automatic-credit-projection.ts";
import { layer2SchemaMatches } from "./_signals.ts";

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const TIMEOUT = 240_000;

async function runRepair(daemon: PlainDaemon, id: string, delivery: "active" | "off" | "revoked"): Promise<unknown> {
  const plan = await repair(`${daemon.place.home}/${id}`, delivery !== "off");
  const start = await daemon.host.runProgram(
    { id, plan: JSON.parse(JSON.stringify(plan)), subject: "numeric-output" },
    { timeoutMs: plan.objective.timeoutMs },
  );
  expect(start).toMatchObject({ cut: { phase: "choosing" } });
  if (delivery === "revoked") {
    await daemon.host.programs.revoke({ id, subscriber: address.subscriber, revision: address.revision });
  }
  for (const patch of ["text", "empty"]) {
    const next = await chooseAsEditor(daemon, id, patch);
    expect(next).toMatchObject({ cut: { phase: "choosing" } });
  }
  return await chooseAsEditor(daemon, id, "zero");
}

function appliedRepair(history: History, operation: string): unknown {
  const receipt = history.entries.find(
    ({ input }) => input.kind === "receipt" && input.receipt.request.operation === operation,
  );
  if (receipt?.input.kind !== "receipt") {
    throw new Error("Missing applied repair");
  }
  return receipt.input.receipt.fields?.subject;
}

// Independent launches have distinct run IDs, native application IDs, deadlines
// and generations. Compare the entire control trace and effective call arguments;
// the same-input journal reconstruction below also compares every byte.
function control(history: History): unknown[] {
  return history.entries.map(({ input, cut, seq }) => ({
    seq, input: input.kind, phase: cut.phase, event: cut.event, state: cut.values,
    option: cut.selection?.option, checkpoint: cut.selection?.checkpoint,
    rule: cut.rule, owner: cut.actor, disposition: cut.disposition,
    operation: cut.request?.operation, action: cut.request?.action, payload: cut.request?.payload,
    receipt: cut.receipt?.fields,
  }));
}

async function hostDispute(
  host: SeatdClient, history: History, reader: SignalSubscriber, after: number,
): Promise<void> {
  const response = history.entries.find(({ input }) =>
    input.kind === "receipt" && input.receipt.outcome === "comparison.checked",
  )?.input;
  if (response?.kind !== "receipt" || typeof response.receipt.fields?.subject !== "string") {
    throw new Error("Missing applied comparison");
  }
  const { request, outcome, fields } = response.receipt;
  const record = {
    key: fields.subject, operation: request.operation, kind: outcome, version: request.inputVersion,
  };
  for (const consistent of [true, false, false]) {
    await host.programs.annotate({ id: address.run, record: { ...record, fields: { consistent } } });
  }
  await reader.catchUp(address);
  const correction = reader.allocations({ ...address, after, limit: 32 });
  expect(correction.changes).toMatchObject([
    { kind: "allocation", rule: "agreement@1", sign: -1 },
    { kind: "allocation", rule: "agreement@1", sign: -1 },
    { kind: "label", rule: "agreement@1", sign: -1 },
    { kind: "exclusion", rule: "agreement@1", sign: 1, reason: "disputed" },
  ]);
  await reader.follow(address.run, history.admission.plan);
  expect(reader.allocations({ ...address, after: correction.through, limit: 32 }).changes).toEqual([]);
}

test(
  "a late check and a contradiction follow the applied tree, without changing the repair journal",
  async () => {
    await using resources = new AsyncDisposableStack();
    const place = await plainPlace("private");
    resources.defer(() => removePlace(place));
    const daemon = await bootPlainDaemon(place, {
      [SEATD_VARIABLE.managedLauncher.current]: PIPE,
      [SEATD_VARIABLE.allowUncapped.current]: "1",
      [SEATD_VARIABLE.roles.current]: "editor",
    });
    resources.defer(() => daemon.close());
    const { host } = daemon;
    const { run: id } = address;
    const disabled = "control";
    const controlResult = await runRepair(daemon, disabled, "off");
    expect(controlResult).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    const baseline: { history: History } = JSON.parse(JSON.stringify(await host.programs.show({ id: disabled })));
    await expect(host.programs.call("deltas", {
      id: disabled, subscriber: address.subscriber, revision: 1, after: 0, limit: 1,
    })).rejects.toThrow();
    const revoked = "revoked";
    const interrupted = await runRepair(daemon, revoked, "revoked");
    expect(interrupted).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    const isolated: { history: History } = JSON.parse(JSON.stringify(await host.programs.show({ id: revoked })));
    expect(control(isolated.history)).toEqual(control(baseline.history));
    await expect(host.programs.call("deltas", {
      id: revoked, subscriber: address.subscriber, revision: 1, after: 0, limit: 1,
    })).rejects.toThrow();
    const result = await runRepair(daemon, id, "active");
    expect(result).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    const { history }: { history: History } = JSON.parse(JSON.stringify(await host.programs.show({ id })));
    expect(control(history)).toEqual(control(baseline.history));
    await stripped(place.home, history);
    const bytes = JSON.stringify(history.entries);
    const [first, second, third, extra] = decisions(history);
    if (!(first && second && third) || extra) {
      throw new Error("Expected three author decisions");
    }
    const subject = appliedRepair(history, second.operation);
    expect(subject).toBeString();
    const delayed = history.entries.find(
      ({ input }) => input.kind === "receipt" && input.receipt.outcome === "regression.checked",
    );
    expect(delayed?.seq ?? 0).toBeGreaterThan(third.seq);

    using store = new SqliteSignalStore(`${place.home}/consumer.sqlite`);
    const { page, repeated, reader, subscription } = await project(host, history, store);
    expect(page.gaps).toEqual([{ reason: "disputed" }]);
    expect(repeated.changes).toEqual([]);
    const allocations = page.changes.filter((row) => row.kind === "allocation");
    expect(allocations.filter((row) => row.rule === "build@1")).toMatchObject([
      { operation: first.operation, recipient: { id: first.id }, sign: 1, value: 0 },
      { operation: second.operation, subject, recipient: { id: second.id }, sign: 1, value: 1 },
      { operation: third.operation, recipient: { id: third.id }, sign: 1, value: 1 },
      { operation: second.operation, subject, recipient: { id: second.id }, sign: -1, value: 1 },
    ]);
    expect(allocations.filter((row) => row.rule === "regression@1")).toMatchObject([
      { operation: second.operation, subject, recipient: { id: second.id }, sign: 1, value: -1 },
    ]);
    const paired = allocations.filter((row) => row.rule === "agreement@1");
    expect(paired).toHaveLength(2);
    expect(Object.fromEntries(paired.map((row) => [row.recipient.id, row.value]))).toEqual({
      [first.id]: 0.25,
      [second.id]: 0.75,
    });
    expect(page.changes.filter((row) => row.kind === "exclusion")).toMatchObject([
      { rule: "build@1", operation: second.operation, subject, sign: 1, reason: "disputed" },
    ]);
    const [share] = paired;
    if (!share) {
      throw new Error("Missing shared allocation");
    }
    const consumer = "audit";
    const publication = store.exports.publish(address, {
      run: id, consumer, purpose: "outcome", split: "train", revoked: false,
      allocation: share.id, operation: share.operation, subject: share.subject, version: share.version,
      decision: share.recipient.id, checkpoint: share.recipient.checkpoint,
    });
    if (publication.status !== "pending") {
      throw new Error("Expected a new outcome publication");
    }
    store.exports.acknowledge(consumer, publication.delivery, "accepted-view");
    await hostDispute(host, history, reader, page.through);
    expect(store.exports.withdrawals(consumer)).toEqual([
      { delivery: publication.delivery, allocation: share.id },
    ]);
    expect(layer2SchemaMatches(daemon)).toEqual([]);
    expect(reproduce(history)).toEqual({ failures: 0, bytes });
    const faulted = reproduce(history, subscription);
    expect(faulted.failures).toBeGreaterThan(0);
    expect(faulted.bytes).toBe(bytes);
    const after: { history: History } = JSON.parse(JSON.stringify(await host.programs.show({ id })));
    expect(JSON.stringify(after.history.entries)).toBe(bytes);
  },
  TIMEOUT,
);
