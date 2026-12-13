import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { expect, test } from "@seatd/host/_seated-tests";
import { type FleetTask, readFleetReply } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { DeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";
import { EXIT_NOT_CONFIRMED, jsonOf, seatdAt } from "./_cli.ts";
import {
  holdNote,
  inbox,
  launch,
  releaseDraft,
  replaceWorker,
  seat,
  turnsThrough,
} from "./_fleet-recovery.ts";
import { type HolderActivityRig, holderActivityRig, until, unwrap } from "./_holder-activity-rig.ts";
import { isRunning } from "./_real-holder.ts";

const TEST_MS = 30_000;
const first = { id: "build", attempt: 1 };
const assign = { action: "assign", id: first.id, seat, goal: "build", criteria: "package" } as const;
const body = "Build the first package";
const brief = {
  delivery: "terminal",
  text: `[fleet ${first.id}#${first.attempt}] ${body}`,
  idempotencyKey: `fleet:${first.id}:${first.attempt}`,
} as const;
const report = { action: "report", ...first, artifact: "package-1" } as const;
const correction = {
  delivery: "terminal",
  idempotencyKey: "fleet:build:2",
  text: "[fleet build#2] Build the corrected package",
} as const;
// The PTY records actual turns but has no transcript. Let delivery reach its final, unverifiable state.
const settings: Readonly<Record<string, string>> = Object.fromEntries([
  ["SEATD_PASTE_CONFIRM_WINDOW_MS", "100"],
]);

async function fleet(client: SeatdClient, args: JsonObject): Promise<FleetTask> {
  const reply: { readonly task: FleetTask } | { readonly tasks: readonly FleetTask[] } = unwrap(
    await client.call("fleet", { args, read: readFleetReply }),
  );
  if (!("task" in reply)) {
    throw new Error("Expected one task");
  }
  return reply.task;
}

async function settled(client: SeatdClient, messageId: string): Promise<DeliveryStatusResult> {
  return await until(async () => {
    const row = unwrap(await client.deliveryStatus(messageId));
    if (row.state === "failed" || row.state === "confirmed" || row.state === "unverifiable") {
      return row;
    }
  }, `outbox message ${messageId} to settle`);
}

async function dispatch(rig: HolderActivityRig): Promise<string> {
  expect((await fleet(rig.host, assign)).recovery).toBeUndefined();
  const messageId = await sendBrief(rig.host, { ...first, text: body });
  await releaseDraft(rig);
  expect(await settled(rig.host, messageId)).toMatchObject({
    state: "unverifiable",
    failureReason: undefined,
    recipient: seat,
    route: "terminal",
  });
  expect(await turnsThrough(rig, `host: ${brief.text}`)).toEqual([`host: ${brief.text}`]);
  return messageId;
}

async function recoverLink(rig: HolderActivityRig, messageId: string): Promise<void> {
  const recovered = await fleet(rig.host, { action: "show", ...first });
  expect(recovered).toMatchObject({ ...first, state: "assigned", recovery: "survived" });
  expect(recovered.messageId).toBe(messageId);
  expect(
    unwrap(await rig.host.call("fleet", { args: { action: "snapshot" }, read: readFleetReply })),
  ).toMatchObject({
    tasks: [
      { ...first, recovery: "survived", seatId: recovered.seatId, messageId, deliveryState: "unverifiable" },
    ],
  });
  const replay = await seatdAt(`${rig.home}/state`, ["fleet", "dispatch", first.id, "1", body, "--json"], {
    env: [["HOME", rig.home]],
  });
  expect(replay.exitCode).toBe(EXIT_NOT_CONFIRMED);
  expect(jsonOf(replay)).toMatchObject({
    ok: false,
    error: "DELIVERY_UNVERIFIABLE",
    result: { ...first, seatId: recovered.seatId, messageId, state: "unverifiable", isLinkConfirmed: true },
  });
  const linked = await fleet(rig.host, { action: "show", ...first });
  expect(linked).toMatchObject({ ...first, messageId, state: "assigned", deliveryState: "unverifiable" });
  expect(linked.updatedAt).toBe(recovered.updatedAt);
}

async function sendBrief(client: SeatdClient, args: JsonObject): Promise<string> {
  const { messageId } = await fleet(client, { ...args, action: "dispatch" });
  if (messageId === undefined) {
    throw new Error("missing dispatch receipt");
  }
  return messageId;
}

async function reviewAfterRestart(rig: HolderActivityRig, messageId: string): Promise<void> {
  const next = await fleet(rig.host, { ...assign, id: "review", goal: "review" });
  const target = { id: next.id, attempt: next.attempt } as const;
  const text = "Review the package";
  const sent = await sendBrief(rig.host, { ...target, text });
  expect(sent).not.toBe(messageId);
  const reported = await fleet(rig.host, { ...report, ...target, artifact: "review-result" });
  expect(reported.messageId).toBe(sent);
  expect((await fleet(rig.host, { action: "show", ...target })).messageId).toBe(sent);
  expect(await settled(rig.host, sent)).toMatchObject({ state: "unverifiable" });
  const turn = `host: [fleet review#1] ${text}`;
  expect(await turnsThrough(rig, turn)).toEqual([`host: ${brief.text}`, turn]);
}

test(
  "a crash after dispatch before the manager reconciles recovers the same delivery, not a second turn",
  async () => {
    const rig = await holderActivityRig(settings);
    try {
      await launch(rig);
      const before = await inbox(rig);
      const messageId = await dispatch(rig);
      await rig.stopDaemon("SIGKILL");
      await rig.restart();

      expect((await inbox(rig)).run).toBe(before.run);
      await recoverLink(rig, messageId);
      expect((await fleet(rig.host, report)).recovery).toBeUndefined();

      expect(await rig.stopDaemon("SIGTERM")).toBe(0);
      await rig.restart();
      expect(await fleet(rig.host, { action: "show", ...first })).toMatchObject({
        ...first,
        state: "reported",
        artifact: report.artifact,
        messageId,
        deliveryState: "unverifiable",
      });
      expect(unwrap(await rig.host.deliveryStatus(messageId))).toMatchObject({
        state: "unverifiable",
        idempotencyKey: brief.idempotencyKey,
      });
      await reviewAfterRestart(rig, messageId);
    } finally {
      await rig.close();
    }
  },
  TEST_MS,
);

test(
  "dispatch replay follows the original episode after the worker's rename folds on exit",
  async () => {
    const rig = await holderActivityRig(settings);
    try {
      const worker = await launch(rig);
      const messageId = await dispatch(rig);
      const renamed = "packager";
      unwrap(await rig.host.seatRename(seat, renamed));
      expect(await fleet(rig.host, { action: "show", ...first })).toMatchObject({ seat: renamed, messageId });
      process.kill(worker.pid, "SIGKILL");
      const exited = await until(async () => {
        const task = await fleet(rig.host, { action: "show", ...first });
        if (task.recovery === "exited") {
          return task;
        }
      }, "the renamed worker's exit");
      expect(exited).toMatchObject({ messageId, deliveryState: "unverifiable" });
      expect(await sendBrief(rig.host, { ...first, text: body })).toBe(messageId);
    } finally {
      await rig.close();
    }
  },
  TEST_MS,
);

async function expectReplacement(
  rig: HolderActivityRig,
  original: { readonly seatId: string; readonly messageId: string },
): Promise<void> {
  const { seatId, messageId } = original;
  const lost = { ...first, recovery: "replaced", seatId, messageId, deliveryState: "unverifiable" };
  expect(await fleet(rig.host, { action: "show", ...first })).toMatchObject(lost);
  expect(
    unwrap(await rig.host.call("fleet", { args: { action: "snapshot" }, read: readFleetReply })),
  ).toMatchObject({ tasks: [lost] });
  const attention = await seatdAt(`${rig.home}/state`, ["fleet", "attention"], {
    env: [["HOME", rig.home]],
  });
  expect(attention.exitCode).toBe(0);
  expect(attention.stdout).toContain("replaced");
  expect(attention.stdout).toContain(`seatd delivery-status ${messageId}`);
  expect(attention.stdout).not.toContain("fleet retry");
}

async function retryOnReplacement(
  rig: HolderActivityRig,
  worker: SeatdClient,
  original: { readonly seatId: string; readonly messageId: string; readonly staleId: string },
): Promise<void> {
  expect(await worker.call("fleet", { args: report, read: readFleetReply })).toMatchObject({
    ok: false,
    error: { kind: "refused", error: "PRINCIPAL_DENIED" },
  });
  const retry = await fleet(rig.host, { action: "retry", ...first, seat });
  expect(retry).toMatchObject({ attempt: 2, state: "assigned" });
  expect(retry.seatId).not.toBe(original.seatId);
  expect(retry.messageId).toBeUndefined();
  expect(retry.recovery).toBeUndefined();
  expect(await fleet(rig.host, { action: "show", ...first })).toMatchObject({
    ...first,
    state: "cancelled",
    messageId: original.messageId,
    seatId: original.seatId,
  });
  const target = { id: retry.id, attempt: retry.attempt } as const;
  const sent = await sendBrief(rig.host, { ...target, text: "Build the corrected package" });
  expect(sent).not.toBe(original.staleId);
  expect(sent).not.toBe(original.messageId);
  await releaseDraft(rig);
  expect(await settled(rig.host, original.staleId)).toMatchObject({
    state: "failed",
    failureReason: "seat gone",
    route: "unknown",
  });
  expect(await settled(rig.host, sent)).toMatchObject({ state: "unverifiable", route: "terminal" });
  expect(await turnsThrough(rig, `host: ${correction.text}`)).toEqual([`host: ${correction.text}`]);
  expect(await fleet(worker, { ...report, attempt: 2, artifact: "package-2" })).toMatchObject({
    state: "reported",
    attempt: 2,
    messageId: sent,
  });
}

test(
  "a same-name replacement cannot take the old inbox item, report or reuse the linked delivery",
  async () => {
    const rig = await holderActivityRig(settings);
    try {
      const old = await launch(rig);
      const before = await inbox(rig);
      const messageId = await dispatch(rig);
      const original = await fleet(rig.host, { action: "show", ...first });
      expect(original.messageId).toBe(messageId);
      await holdNote(rig, before.inbox);
      // Same name and key as the retry. This ordinary delivery must not follow the replacement.
      const stale = unwrap(await rig.host.sendMessage({ ...correction, seat: original.seatId }));
      expect(stale.state).toBe("queued");

      await rig.stopDaemon("SIGKILL");
      process.kill(old.pid, "SIGKILL");
      await until(async () => !(await isRunning(old.pid)) || undefined, "the original worker to exit");
      await rig.restart();
      const replacement = await replaceWorker(rig, before.run);
      await expectReplacement(rig, { seatId: original.seatId, messageId });
      expect(await rig.host.sendMessage({ ...brief, seat: original.seatId })).toMatchObject({
        ok: false,
        error: { kind: "refused", error: "UNKNOWN_SEAT" },
      });
      expect(unwrap(await rig.host.deliveryStatus(messageId))).toMatchObject({
        state: "unverifiable",
        route: "unknown",
        idempotencyKey: brief.idempotencyKey,
      });
      const worker = unwrap(
        await createSeatdClient({ socketPath: `${rig.home}/state/seatd.sock`, token: replacement.token }),
      );
      try {
        await retryOnReplacement(rig, worker, {
          seatId: original.seatId,
          messageId,
          staleId: stale.messageId,
        });
      } finally {
        worker.close();
      }
    } finally {
      await rig.close();
    }
  },
  TEST_MS,
);
