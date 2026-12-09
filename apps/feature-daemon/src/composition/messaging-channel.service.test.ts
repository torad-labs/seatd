import { describe, expect, test } from "bun:test";
import type { MessageChannelOutcome } from "#features/messaging/message-channel.port.ts";
import { enqueue, OPERATOR_DRAFT, world } from "./_messaging-channel-world.ts";

const LONG_MESSAGE_COPIES = 20;

test("paced rows stay queued before intent and resume in order without touching the editor", async () => {
  const options = { isPaced: true };
  const rig = world(options);
  const first = rig.send("first queued native message");
  const second = rig.send("second queued native message");
  const before = [rig.repository.get(first), rig.repository.get(second)];
  await rig.messaging.pump();
  await rig.messaging.pump();
  expect([rig.repository.get(first), rig.repository.get(second)]).toEqual(before);
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("queued");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("queued");
  expect(rig.channelMessages).toEqual([]);
  expect(rig.terminal.turns).toEqual([]);
  options.isPaced = false;
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual([
    "host: first queued native message",
    "host: second queued native message",
  ]);
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("confirmed");
});

test("only sends awaiting confirmation occupy a slot; settled uncertainty never replays or leaks capacity", async () => {
  const rig = world({ outcome: { kind: "sent" }, maxOutstanding: 1 });
  const first = rig.send("first native message waiting for its transcript");
  const second = rig.send("second native message waiting for admission");
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("actuated");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("queued");
  expect(rig.channelMessages).toEqual(["host: first native message waiting for its transcript"]);
  rig.terminal.transcript.recordReceipt(rig.seat, first);
  await rig.messaging.pump();
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("actuated");

  const uncertain = world({ outcome: { kind: "uncertain", reason: "partial write" }, maxOutstanding: 1 });
  const ambiguous = uncertain.send("possibly received native message");
  const next = uncertain.send("later distinct note after settled uncertainty");
  await uncertain.messaging.pump();
  await uncertain.messaging.pump();
  expect(uncertain.messaging.deliveryStatus(ambiguous)?.state).toBe("unverifiable");
  expect(uncertain.messaging.deliveryStatus(next)?.state).toBe("unverifiable");
  expect(uncertain.channelMessages).toEqual([
    "host: possibly received native message",
    "host: later distinct note after settled uncertainty",
  ]);
  expect(uncertain.terminal.turns).toEqual([]);
});

test("a deferred peer does not delay an explicit terminal user turn", async () => {
  const rig = world({ isPaced: true });
  const peer = rig.send("peer message waiting for native capacity");
  const user = enqueue(rig.messaging, {
    recipient: rig.seat,
    text: "my own user turn",
    delivery: "terminal",
  });
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(peer)?.state).toBe("queued");
  expect(rig.messaging.deliveryStatus(user)?.state).toBe("confirmed");
  expect(rig.terminal.turns).toEqual(["host: my own user turn"]);
});
const GATE_OBSERVATION_MS = 10;
test("native delivery does not take the terminal keyboard gate", async () => {
  const rig = world();
  let release: (() => void) | undefined;
  const operator = rig.seatInput.exclusive(
    rig.seat,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  rig.send("peer note while the operator owns the keyboard");
  const pumping = rig.messaging.pump();
  try {
    const finished = await Promise.race([
      pumping.then(() => true),
      Bun.sleep(GATE_OBSERVATION_MS).then(() => false),
    ]);
    expect(finished).toBe(true);
    expect(rig.channelMessages).toEqual(["host: peer note while the operator owns the keyboard"]);
  } finally {
    release?.();
    await operator;
    await pumping;
  }
});
test("a proven zero-byte transient refusal retries in order and never types", async () => {
  const options: { outcome?: MessageChannelOutcome | undefined; maxOutstanding: number } = {
    outcome: { kind: "refused", reason: "identity observation temporarily incomplete", retryable: true },
    maxOutstanding: 1,
  };
  const rig = world(options);
  const first = rig.send("peer note waiting for an authoritative identity observation");
  const second = rig.send("later peer note must not overtake");
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("actuating");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("queued");
  options.outcome = undefined;
  await rig.messaging.pump();
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("confirmed");
  expect(rig.terminal.turns).toEqual([]);
});
const RETRY_EXPIRED_MS = 20_001;
test("pacing deferrals neither fail a held row nor stop a recovered row from sending", async () => {
  const options: { isPaced: boolean; outcome?: MessageChannelOutcome | undefined } = {
    isPaced: false,
    outcome: { kind: "refused", reason: "identity temporarily unavailable", retryable: true },
  };
  const rig = world(options);
  const id = rig.send("held native note recovers after a long capacity wait");
  await rig.messaging.pump();
  const held = rig.repository.get(id);
  options.isPaced = true;
  rig.advance(RETRY_EXPIRED_MS);
  await rig.messaging.pump();
  expect(rig.repository.get(id)).toEqual(held);
  options.isPaced = false;
  options.outcome = undefined;
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(id)?.state).toBe("confirmed");
  expect(rig.terminal.turns).toEqual([]);
});

test("an expired fresh native refusal settles its row and lets the next row take its turn", async () => {
  const rig = world({
    prepareRefusal: { reason: "inbox still unreachable", retryable: true },
  });
  const first = rig.send("first unreachable note");
  const next = rig.send("later note must not lose a cycle after the first settles");
  const enqueuedAt = rig.repository.get(next)?.enqueuedAt ?? 0;
  await rig.messaging.pump();
  rig.advance(RETRY_EXPIRED_MS);
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("failed");
  expect(rig.repository.get(first)?.failureReason).toBe("inbox still unreachable");
  expect(rig.repository.get(next)?.heldAt).toBe(enqueuedAt + RETRY_EXPIRED_MS);
  expect(rig.channelMessages).toEqual([]);
  expect(rig.messaging.deliveryStatus(next)?.state).toBe("actuating");
});

test("a short native acknowledgment confirms by its frame id without blocking later messages", async () => {
  const rig = world({ maxOutstanding: 1 });
  const first = rig.send("ok");
  const second = rig.send("later native message");
  await rig.messaging.pump();
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("confirmed");
  expect(rig.terminal.turns).toEqual([]);
});
const LATE_NATIVE_RECEIPT_MS = 180_001;
test("an expired native send releases capacity and a queried late receipt never replays the original", async () => {
  const rig = world({
    outcome: { kind: "sent" },
    maxOutstanding: 1,
  });
  const first = rig.send("first message eventually recorded by the native recipient");
  const second = rig.send("second message waiting for actual admission evidence");
  await rig.messaging.pump();
  rig.advance(LATE_NATIVE_RECEIPT_MS);
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("unverifiable");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("queued");
  rig.terminal.transcript.recordReceipt(rig.seat, first);
  await rig.messaging.pump();
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("confirmed");
  expect(rig.channelMessages).toEqual([
    "host: first message eventually recorded by the native recipient",
    "host: second message waiting for actual admission evidence",
  ]);
  expect(rig.terminal.turns).toEqual([]);
});

describe("messages over a program's own channel", () => {
  test("a long message reaches the inbox without changing the operator's input, even behind a terminal modal", async () => {
    const rig = world({ isModal: true, draft: OPERATOR_DRAFT });
    const text = "message with enough words to scroll outside seven terminal rows ".repeat(
      LONG_MESSAGE_COPIES,
    );
    const id = rig.send(text);
    await rig.messaging.pump();
    expect(rig.channelMessages).toEqual([`host: ${text.trim()}`]);
    expect(rig.terminal.turns).toEqual([]);
    expect(rig.terminal.screen.readInputLine(rig.seat)).toEqual({
      ok: true,
      value: OPERATOR_DRAFT,
    });
    expect(rig.messaging.deliveryStatus(id)?.state).toBe("confirmed");
    expect(rig.messaging.deliveryStatus(id)?.attempts).toBe(0);
  });
});

test("a queued terminal turn does not become a peer when the native default is enabled", async () => {
  const options = { hasChannel: false };
  const rig = world(options);
  rig.send("already queued user instructions");
  options.hasChannel = true;
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual([]);
  expect(rig.terminal.turns).toEqual(["host: already queued user instructions"]);
});

test("a queued native message never falls back to typing after a profile reload", async () => {
  const options = { hasChannel: true };
  const rig = world(options);
  rig.send("already queued peer instructions");
  options.hasChannel = false;
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual(["host: already queued peer instructions"]);
  expect(rig.terminal.turns).toEqual([]);
});

test("an explicit user-turn terminal route overrides a native peer channel", async () => {
  const rig = world();
  const sent = rig.messaging.sendMessage({
    recipient: rig.seat,
    text: "the user's own instructions",
    delivery: "terminal",
  });
  expect(sent.ok).toBe(true);
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual([]);
  expect(rig.terminal.turns).toEqual(["host: the user's own instructions"]);
});

describe("native channel receipts and terminal compatibility", () => {
  test("a full native socket write without an acknowledgment waits for the actual transcript turn", async () => {
    const rig = world({ outcome: { kind: "sent" } });
    const id = rig.send("native message awaiting its actual turn");
    await rig.messaging.pump();
    expect(rig.messaging.deliveryStatus(id)?.state).toBe("actuated");
    rig.terminal.transcript.append(rig.seat, "host: native message awaiting its actual turn");
    await rig.messaging.pump();
    expect(rig.messaging.deliveryStatus(id)?.state).toBe("actuated");
    rig.terminal.transcript.recordReceipt(rig.seat, id);
    await rig.messaging.pump();
    expect(rig.messaging.deliveryStatus(id)?.state).toBe("confirmed");
    expect(rig.terminal.turns).toEqual([]);
  });

  test("a program with no message channel keeps terminal delivery", async () => {
    const rig = world({ hasChannel: false });
    const id = rig.send("ordinary terminal message");
    await rig.messaging.pump();
    expect(rig.terminal.turns).toEqual(["host: ordinary terminal message"]);
    expect(rig.channelMessages).toEqual([]);
    expect(rig.messaging.deliveryStatus(id)?.state).toBe("confirmed");
  });

  test.each([
    { kind: "refused", reason: "recipient declined messages" } as const,
    { kind: "uncertain", reason: "socket closed before acknowledgment" } as const,
  ])("a $kind socket send never falls back to typing or gets replayed", async (outcome) => {
    const rig = world({ outcome, draft: OPERATOR_DRAFT });
    const id = rig.send("deliver once", "stable-key");
    await rig.messaging.pump();
    let expected: "failed" | "unverifiable" = "unverifiable";
    if (outcome.kind === "refused") {
      expected = "failed";
    }
    expect(rig.messaging.deliveryStatus(id)?.state).toBe(expected);
    expect(rig.send("deliver once", "stable-key")).toBe(id);
    await rig.messaging.pump();
    expect(rig.channelMessages).toEqual(["host: deliver once"]);
    expect(rig.terminal.turns).toEqual([]);
    expect(rig.terminal.screen.readInputLine(rig.seat)).toEqual({
      ok: true,
      value: OPERATOR_DRAFT,
    });
  });

  test("several channel messages keep their enqueue order", async () => {
    const rig = world();
    rig.send("first message");
    rig.send("second message");
    await rig.messaging.pump();
    expect(rig.channelMessages).toEqual(["host: first message", "host: second message"]);
    expect(rig.terminal.turns).toEqual([]);
  });
});
