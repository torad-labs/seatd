import { expect, test } from "bun:test";
import type { MessageChannelOutcome } from "#features/messaging/message-channel.port.ts";
import { enqueue, OPERATOR_DRAFT, world } from "./_messaging-channel-world.ts";

const LONG_MESSAGE_COPIES = 20;

test("native pacing preserves enqueue order without delaying an explicit terminal turn", async () => {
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

  const user = enqueue(rig.messaging, {
    recipient: rig.seat,
    text: "my own user turn",
    delivery: "terminal",
  });
  await rig.messaging.pump();
  expect([rig.repository.get(first), rig.repository.get(second)]).toEqual(before);
  expect(rig.messaging.deliveryStatus(user)?.state).toBe("confirmed");
  expect(rig.channelMessages).toEqual([]);
  expect(rig.terminal.turns).toEqual(["host: my own user turn"]);

  options.isPaced = false;
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual([
    "host: first queued native message",
    "host: second queued native message",
  ]);
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("confirmed");
  expect(rig.terminal.turns).toEqual(["host: my own user turn"]);
});

const LATE_NATIVE_RECEIPT_MS = 180_001;
test("a receipt or an expired window frees the slot, an echo does not, and a late receipt replays nothing", async () => {
  const rig = world({ outcome: { kind: "sent" }, maxOutstanding: 1 });
  const first = rig.send("first native message waiting for its transcript");
  const second = rig.send("second native message waiting for admission");
  const third = rig.send("third native message waiting for the second to expire");
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("actuated");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("queued");
  expect(rig.channelMessages).toEqual(["host: first native message waiting for its transcript"]);

  // A textual echo cannot prove receipt of a native frame or release its slot.
  rig.terminal.transcript.append(rig.seat, "host: first native message waiting for its transcript");
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("actuated");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("queued");
  rig.terminal.transcript.recordReceipt(rig.seat, first);
  await rig.messaging.pump();
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("actuated");

  rig.advance(LATE_NATIVE_RECEIPT_MS);
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("unverifiable");
  expect(rig.messaging.deliveryStatus(third)?.state).toBe("queued");
  rig.terminal.transcript.recordReceipt(rig.seat, second);
  await rig.messaging.pump();
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("confirmed");
  expect(rig.repository.get(second)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(third)?.state).toBe("actuated");
  expect(rig.channelMessages).toEqual([
    "host: first native message waiting for its transcript",
    "host: second native message waiting for admission",
    "host: third native message waiting for the second to expire",
  ]);
  expect(rig.terminal.turns).toEqual([]);
});

const GATE_OBSERVATION_MS = 10;
test("a native message bypasses a held keyboard gate and leaves even a modal draft untouched", async () => {
  const rig = world({ isModal: true, draft: OPERATOR_DRAFT });
  const text = "message with enough words to scroll outside seven terminal rows ".repeat(LONG_MESSAGE_COPIES);
  let release: (() => void) | undefined;
  const operator = rig.seatInput.exclusive(
    rig.seat,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const id = rig.send(text);
  const pumping = rig.messaging.pump();
  try {
    const finished = await Promise.race([
      pumping.then(() => true),
      Bun.sleep(GATE_OBSERVATION_MS).then(() => false),
    ]);
    expect(finished).toBe(true);
    expect(rig.channelMessages).toEqual([`host: ${text.trim()}`]);
    expect(rig.terminal.turns).toEqual([]);
    expect(rig.terminal.screen.readInputLine(rig.seat)).toEqual({
      ok: true,
      value: OPERATOR_DRAFT,
    });
    expect(rig.messaging.deliveryStatus(id)?.state).toBe("confirmed");
    expect(rig.messaging.deliveryStatus(id)?.attempts).toBe(0);
  } finally {
    release?.();
    await operator;
    await pumping;
  }
});
const RETRY_EXPIRED_MS = 20_001;
test("a zero-byte refusal keeps its place through pacing and retries before later messages", async () => {
  const options: { outcome?: MessageChannelOutcome | undefined; maxOutstanding: number; isPaced: boolean } = {
    isPaced: false,
    outcome: { kind: "refused", reason: "identity observation temporarily incomplete", retryable: true },
    maxOutstanding: 1,
  };
  const rig = world(options);
  // Too short for text matching: only the native frame ID can release this slot after retry.
  const first = rig.send("ok");
  const second = rig.send("later peer note must not overtake");
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("actuating");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("queued");
  const held = rig.repository.get(first);
  options.isPaced = true;
  rig.advance(RETRY_EXPIRED_MS);
  await rig.messaging.pump();
  expect(rig.repository.get(first)).toEqual(held);
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("queued");
  options.isPaced = false;
  options.outcome = undefined;
  await rig.messaging.pump();
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("confirmed");
  expect(rig.channelMessages).toEqual(["host: ok", "host: ok", "host: later peer note must not overtake"]);
  expect(rig.terminal.turns).toEqual([]);
});

test("an expired fresh native refusal settles its row and lets the next row take its turn", async () => {
  const rig = world({
    prepareRefusal: { kind: "refused", reason: "inbox still unreachable", retryable: true },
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

const HIS_WORDS = "Ship it tonight.\n\nThen:\n- merge the PR\n- tell me when it's live";
const HIS_WORDS_STAMPED = "host: Ship it tonight. Then: - merge the PR - tell me when it's live";

test("the route is fixed when a message is queued, and a person's own turn is typed exactly as written", async () => {
  const options = { hasChannel: false };
  const rig = world(options);
  const user = rig.send("already queued user instructions");
  options.hasChannel = true;
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual([]);
  expect(rig.terminal.turns).toEqual(["host: already queued user instructions"]);
  expect(rig.messaging.deliveryStatus(user)?.state).toBe("confirmed");

  // A channel would make a person's own turn another session's message (15-fleet-commands.md section 4.3).
  const own = { recipient: rig.seat, text: HIS_WORDS, verbatim: true } as const;
  enqueue(rig.messaging, { recipient: rig.seat, text: "the user's own instructions", delivery: "terminal" });
  const verbatim = enqueue(rig.messaging, own);
  expect(rig.messaging.deliveryStatus(verbatim)?.text).toBe(HIS_WORDS);
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual([]);
  const userTurns = [
    "host: already queued user instructions",
    "host: the user's own instructions",
    HIS_WORDS,
  ];
  expect(rig.terminal.turns).toEqual(userTurns);
  expect(rig.messaging.deliveryStatus(verbatim)?.state).toBe("confirmed");

  const peer = rig.send("already queued peer instructions");
  options.hasChannel = false;
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual(["host: already queued peer instructions"]);
  expect(rig.messaging.deliveryStatus(peer)?.state).toBe("confirmed");
  expect(rig.terminal.turns).toEqual(userTurns);

  const plain = enqueue(rig.messaging, own);
  const stamped = rig.send(HIS_WORDS);
  expect(rig.messaging.deliveryStatus(stamped)?.text).toBe(HIS_WORDS_STAMPED);
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(plain)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(stamped)?.state).toBe("confirmed");
  expect(rig.channelMessages).toEqual(["host: already queued peer instructions"]);
  expect(rig.terminal.turns).toEqual([...userTurns, HIS_WORDS, HIS_WORDS_STAMPED]);
});

test("a settled native result spends its key once and frees the sole slot without ever typing", async () => {
  for (const [label, outcome, expected] of [
    ["receipt", undefined, "confirmed"],
    ["declined", { kind: "refused", reason: "recipient declined messages" }, "failed"],
    ["ambiguous", { kind: "uncertain", reason: "socket closed before acknowledgment" }, "unverifiable"],
    ["partial", { kind: "uncertain", reason: "partial write" }, "unverifiable"],
  ] as const) {
    const rig = world({ outcome, draft: OPERATOR_DRAFT, maxOutstanding: 1 });
    const first = rig.send("deliver once", "stable-key");
    const next = rig.send("later distinct note after settled uncertainty");
    await rig.messaging.pump();
    expect(rig.messaging.deliveryStatus(first)?.state, label).toBe(expected);
    expect(rig.send("deliver once", "stable-key"), label).toBe(first);
    await rig.messaging.pump();
    expect(rig.messaging.deliveryStatus(next)?.state, label).toBe(expected);
    const short = rig.send("ok");
    const following = rig.send("later native message");
    await rig.messaging.pump();
    await rig.messaging.pump();
    expect(rig.messaging.deliveryStatus(following)?.state, label).toBe(expected);
    for (const id of [first, short, next]) {
      expect(rig.messaging.deliveryStatus(id)?.state, label).toBe(expected);
    }
    expect(rig.channelMessages, label).toEqual([
      "host: deliver once",
      "host: later distinct note after settled uncertainty",
      "host: ok",
      "host: later native message",
    ]);
    expect(rig.terminal.turns, label).toEqual([]);
    expect(rig.terminal.screen.readInputLine(rig.seat), label).toEqual({ ok: true, value: OPERATOR_DRAFT });
  }
});
