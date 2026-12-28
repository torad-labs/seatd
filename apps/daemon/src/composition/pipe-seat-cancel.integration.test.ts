import { expect, test } from "bun:test";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import { PIPE_WRITE_WINDOW_MS } from "#features/seats/seat-pipe-line.service.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import records from "../../../../fixtures/acp-steer-records/records.json" with { type: "json" };
import {
  launcherAsks,
  launcherWrote,
  pipeInboxOf,
  type Rig,
  sessionWrites,
  TICK_MS,
  withRig,
} from "./_pipe-inbox-rig.ts";
import { SEAT } from "./_pipe-seat-world.ts";

// The bridge's fixture is read through the actual daemon profile, transcript adapter and launcher input lane.
const SCOPE = "original-acp-child";
const MESSAGE_ID = "m1";

/** Claude's ceiling on a cancel's wait, `cancelSettleMs`, and a tick past it. */
const PAST_THE_CEILING_TICKS = 3;
/** A peer's message the bridge takes while the tool runs: its enqueue, then the bare dequeue the inbox counts. */
const PEER_TAKEN = [
  {
    type: "queue-operation",
    operation: "enqueue",
    commandUuid: "peer-1",
    content: "linux is green",
    origin: { kind: "peer", from: "builder" },
  },
  { type: "queue-operation", operation: "dequeue", commandUuid: "peer-1" },
];

async function ticks(inbox: ReturnType<typeof pipeInboxOf>, count: number): Promise<void> {
  for (let tick = 0; tick < count; tick += 1) {
    await inbox.tick();
  }
}

async function cancelling(
  rig: Rig,
  inbox: ReturnType<typeof pipeInboxOf>,
  caller: ReturnType<typeof listenerOf>,
  options: { readonly intent: "cancel" | "now"; readonly target?: PipeTarget },
): Promise<{
  readonly actor: ReturnType<typeof listenerOf>;
  readonly next: ReturnType<typeof launcherAsks>;
  readonly messageLine: string;
  readonly cancelLine: string;
}> {
  const { intent, target = { cancelScope: SCOPE } } = options;
  rig.again.next.clock.advance(TICK_MS);
  const first = launcherAsks(rig, target);
  inbox.queue.receive(message(MESSAGE_ID, records.words, "app"), caller);
  const offered = await launcherWrote(rig, first, target);
  await inbox.settle();
  const [enqueued] = records.steeredDuringTool;
  sessionWrites(rig, enqueued ?? {});
  await ticks(inbox, 2);
  const actor = listenerOf();
  inbox.queue.receive({ kind: intent, id: MESSAGE_ID }, actor);
  const { line, next } = await launcherWrote(rig, offered.next, target);
  await inbox.settle();
  return { actor, next, messageLine: offered.line, cancelLine: line };
}

test("only correlated intake completes Send now and makes cancellation too late", async () => {
  for (const intent of ["cancel", "now"] as const) {
    await withRig(async (rig) => {
      const inbox = pipeInboxOf(rig);
      const caller = listenerOf();
      const { actor, messageLine, cancelLine } = await cancelling(rig, inbox, caller, { intent });
      expect(JSON.parse(messageLine), intent).toMatchObject({ uuid: records.uuid, seatdInbox: true });
      expect(cancelLine, intent).toContain(records.uuid);
      for (const record of PEER_TAKEN) {
        sessionWrites(rig, record);
      }
      await inbox.tick();
      expect(actor.heard, intent).toEqual([]);
      expect(caller.receiptsOf(MESSAGE_ID), intent).toEqual(["accepted", "entering", "held"]);
      const [, taken] = records.steeredDuringTool;
      sessionWrites(rig, taken ?? {});
      await inbox.tick();

      const expected = {
        now: { now: MESSAGE_ID, receipt: "done" },
        cancel: { cancel: MESSAGE_ID, receipt: "refused", reason: "already-entered" },
      } as const;
      expect(actor.heard, intent).toEqual([expected[intent]]);
      expect(caller.receiptsOf(MESSAGE_ID), intent).toEqual([
        "accepted",
        "entering",
        "held",
        "entered",
        "settled",
      ]);
    });
  }
});

test("late intake completes Send now without sending a second prompt", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const { actor, next } = await cancelling(rig, inbox, caller, { intent: "now" });
    // Identical text under a different UUID is not evidence either.
    sessionWrites(rig, { type: "user", uuid: "desktop-message", message: { content: records.words } });
    await ticks(inbox, PAST_THE_CEILING_TICKS);
    expect(actor.heard).toEqual([]);
    expect(caller.receiptsOf(MESSAGE_ID)).toEqual(["accepted", "entering", "held"]);
    const repeated = listenerOf();
    inbox.queue.receive({ kind: "now", id: MESSAGE_ID }, repeated);
    await inbox.settle();
    const [, taken] = records.steeredDuringTool;
    sessionWrites(rig, taken ?? {});
    await ticks(inbox, PAST_THE_CEILING_TICKS);
    expect(await next).toEqual({ ok: true, value: undefined });
    expect(actor.heard).toEqual([{ now: MESSAGE_ID, receipt: "done" }]);
    expect(repeated.heard).toEqual(actor.heard);
    expect(caller.receiptsOf(MESSAGE_ID)).toEqual(["accepted", "entering", "held", "entered", "settled"]);
  });
});

test("a bridge exit before a cancel verdict ends the message uncertain, not dropped", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const { actor } = await cancelling(rig, inbox, caller, { intent: "cancel" });
    inbox.queue.seatEnded("seat-gone");
    await inbox.settle();

    expect(actor.heard).toEqual([{ cancel: MESSAGE_ID, receipt: "refused", reason: "seat-gone" }]);
    expect(caller.heard.at(-1)).toEqual({ id: MESSAGE_ID, receipt: "uncertain", reason: "seat-gone" });
  });
});

test("a withdrawal never resends to a new child, with or without the old child's cancel scope", async () => {
  for (const original of [{ childId: "ACP", cancelScope: SCOPE }, { childId: "native" }]) {
    await withRig(async (rig) => {
      const inbox = pipeInboxOf(rig);
      const caller = listenerOf();
      const { actor, next } = await cancelling(rig, inbox, caller, { intent: "now", target: original });
      const replacement = launcherAsks(rig, { childId: "replacement", cancelScope: "replacement-acp-child" });
      expect(await next, original.childId).toEqual({ ok: true, value: undefined });
      const [, takenBack] = records.cancelledInQueue;
      sessionWrites(rig, takenBack ?? {});
      const ticksAfterReplacement = ticks(inbox, PAST_THE_CEILING_TICKS + 1);
      expect(await replacement, original.childId).toEqual({ ok: true, value: undefined });
      await ticksAfterReplacement;

      expect(actor.heard, original.childId).toEqual([
        expect.objectContaining({ now: MESSAGE_ID, receipt: "refused", reason: "entry-failed" }),
      ]);
      expect(caller.receiptsOf(MESSAGE_ID), original.childId).not.toContain("entered");
    });
  }
});

test("only a UUID-confirmed withdrawal authorizes the cancel to report dropped", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const { actor } = await cancelling(rig, inbox, caller, { intent: "cancel" });
    const [, takenBack] = records.cancelledInQueue;
    sessionWrites(rig, takenBack ?? {});
    await inbox.tick();

    expect(actor.heard).toEqual([{ cancel: MESSAGE_ID, receipt: "done" }]);
    expect(caller.heard.at(-1)).toMatchObject({ id: MESSAGE_ID, receipt: "cancelled", left: "dropped" });
    expect(caller.receiptsOf(MESSAGE_ID)).not.toContain("entered");
  });
});

test("an acknowledged message without any outcome becomes uncertain when its original child is replaced", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    rig.again.next.clock.advance(TICK_MS);
    const first = launcherAsks(rig, { cancelScope: SCOPE });
    inbox.queue.receive(message(MESSAGE_ID, records.words, "app"), caller);
    const { next } = await launcherWrote(rig, first, { cancelScope: SCOPE });
    await inbox.settle();

    void launcherAsks(rig, { cancelScope: "replacement-acp-child" }).catch((error: unknown) => {
      reportError(error);
    });
    expect(await next).toEqual({ ok: true, value: undefined });
    await inbox.tick();
    expect(caller.receiptsOf(MESSAGE_ID)).toEqual(["accepted", "entering", "uncertain"]);
  });
});

test("another message's identical enqueue cannot confirm an unacknowledged scoped write", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    rig.again.next.clock.advance(TICK_MS);
    const first = launcherAsks(rig, { cancelScope: SCOPE });
    inbox.queue.receive(message(MESSAGE_ID, records.words, "app"), caller);
    expect((await first).ok).toBe(true);
    const [queued] = records.steeredDuringTool;
    sessionWrites(rig, { ...queued, commandUuid: "a-different-message" });
    rig.again.next.clock.advance(PIPE_WRITE_WINDOW_MS);
    await inbox.settle();
    await ticks(inbox, PAST_THE_CEILING_TICKS);

    expect(caller.receiptsOf(MESSAGE_ID)).toEqual(["accepted", "entering", "uncertain"]);
  });
});

test("native Send now consumes the original UUID evidence rather than waiting on a replacement's transcript", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const actor = listenerOf();
    const target = { childId: "native-A" };
    rig.again.next.clock.advance(TICK_MS);
    const first = launcherAsks(rig, target);
    inbox.queue.receive(message(MESSAGE_ID, records.words, "app"), caller);
    const { next } = await launcherWrote(rig, first, target);
    await inbox.settle();
    inbox.queue.receive({ kind: "now", id: MESSAGE_ID }, actor);
    const cancelled = await launcherWrote(rig, next, target);
    await inbox.settle();
    sessionWrites(rig, { type: "user", uuid: records.uuid, message: { content: records.words } });

    rig.replaceWithoutTranscript();
    expect(rig.transcripts.locate(SEAT)).toBeUndefined();
    const replacement = launcherAsks(rig, { childId: "acp-B", cancelScope: "scope-B" });
    const after = ticks(inbox, PAST_THE_CEILING_TICKS + 1);
    expect(await replacement).toEqual({ ok: true, value: undefined });
    await after;
    expect(actor.heard).toEqual([{ now: MESSAGE_ID, receipt: "refused", reason: "already-entered" }]);
    expect(caller.receiptsOf(MESSAGE_ID)).toContain("entered");
    expect(await cancelled.next).toEqual({ ok: true, value: undefined });
  });
});

test("acknowledging A's priority-now line while advertising B does not detach any of B's tools", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const { next } = await cancelling(rig, inbox, caller, { intent: "now" });
    const [, withdrawn] = records.cancelledInQueue;
    sessionWrites(rig, withdrawn ?? {});
    const pendingTick = inbox.tick();
    const { line, next: replacement } = await launcherWrote(rig, next, { childId: "B", cancelScope: "B" });
    expect(JSON.parse(line)).toMatchObject({ priority: "now" });
    await pendingTick;

    const after = ticks(inbox, PAST_THE_CEILING_TICKS + 1);
    expect(await replacement).toEqual({ ok: true, value: undefined });
    await after;
  });
});

test("a UUID-scoped hook drop never authorizes the pending Send now to resubmit", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    const { actor, next } = await cancelling(rig, inbox, caller, { intent: "now" });
    const [, removed] = records.cancelledInQueue;
    sessionWrites(rig, { ...removed, reason: "dropped_by_hook" });
    const after = ticks(inbox, PAST_THE_CEILING_TICKS + 1);

    expect(await next).toEqual({ ok: true, value: undefined });
    await after;
    expect(actor.heard).toEqual([{ now: MESSAGE_ID, receipt: "refused", reason: "already-final" }]);
    expect(caller.heard.at(-1)).toMatchObject({ receipt: "cancelled", left: "dropped" });
  });
});

test("absorption keeps seatWasIdle false even when the same read also sees the user line", async () => {
  await withRig(async (rig) => {
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    rig.again.next.clock.advance(TICK_MS);
    const first = launcherAsks(rig, { cancelScope: SCOPE });
    inbox.queue.receive(message(MESSAGE_ID, records.words, "app"), caller);
    await launcherWrote(rig, first, { cancelScope: SCOPE });
    await inbox.settle();
    const [, absorbed] = records.steeredDuringTool;
    sessionWrites(rig, absorbed ?? {});
    sessionWrites(rig, { type: "user", uuid: records.uuid, message: { content: records.words } });
    await inbox.tick();

    expect(caller.heard).toContainEqual({ id: MESSAGE_ID, receipt: "entered", seatWasIdle: false });
  });
});
