import { describe, expect, test } from "bun:test";
import { buildOkFrame } from "@seatd/protocol/frame-builders";
import { encodeFrame } from "@seatd/protocol/frame-codec";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { jsonStringBytes } from "#kernel/json-string-bytes.ts";
import {
  builder,
  gym,
  harness,
  host,
  orchestrator,
  outbox,
  queuedRow,
  refusalOf,
  replyOf,
  settle,
  stringAt,
} from "./_dispatch-world.ts";

/** What a message may take on the wire once it is stamped, in bytes. */
const STAMPED_TEXT_BOUND = 65_536;
/** The stamp `host: ` takes six bytes, so the text that fills the bound exactly is the rest. */
const HOST_STAMP_BYTES = 6;
const TEXT_AT_BOUND: number = STAMPED_TEXT_BOUND - HOST_STAMP_BYTES;
const TEXT_PAST_BOUND: number = TEXT_AT_BOUND + 1;
/** A quote is escaped on the wire and takes two bytes, so half the text's room holds quotes. */
const QUOTES_AT_BOUND = 32_765;
const QUOTES_PAST_BOUND: number = QUOTES_AT_BOUND + 1;
const SPACED_WORDS = 10_000;
const KEY_BOUND_BYTES = 1024;
const KEY_PAST_BOUND: number = KEY_BOUND_BYTES + 1;
const ESCAPED_KEY_LENGTH = 256;
const PRIVILEGED_CALLERS = [
  [host, "host"],
  [gym, "gym"],
  [orchestrator, "orchestrator"],
] as const;

test("deliveryStatus returns unchanged state on expiry and cannot miss a move before or after the next read", async () => {
  const world = harness();
  const original = queuedRow();
  const { messageId } = original;
  const { deliveries } = world.features;
  expect(refusalOf(await world.run("deliveryStatus", { messageId }))).toEqual({
    code: "BACKEND_DENIED",
    reason: "unknown message id",
  });
  deliveries.insert(original);
  const timed = world.run("deliveryStatus", {
    messageId: original.messageId,
    afterState: "queued",
    timeoutMs: 1,
  });
  await settle();
  world.features.clock.advance(1);
  expect(replyOf(await timed).state).toBe("queued");
  const waiting = world.run("deliveryStatus", { messageId, afterState: "queued" });
  await settle();
  deliveries.update({ ...original, state: "actuating" });
  expect(replyOf(await waiting)).toMatchObject({ messageId, state: "actuating" });
  deliveries.update({ ...original, state: "confirmed" });
  expect(replyOf(await world.run("deliveryStatus", { messageId, afterState: "actuating" }))).toMatchObject({
    messageId,
    state: "confirmed",
  });
});

describe("sendMessage stamps the sender", () => {
  test("stamped sender and normalized text survive a keyed retry and cannot be forged by privileged callers", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    const calls = [
      { principal: host, spelling: "host", text: "hi there", normalized: "hi there", idempotencyKey: "k-1" },
      ...PRIVILEGED_CALLERS.map(([principal, spelling]) => ({
        principal,
        spelling,
        text: "ship\n  it",
        normalized: "ship it",
        idempotencyKey: `key-${spelling}`,
      })),
    ];
    const receipts = await Promise.all(
      calls.map(async ({ principal, spelling, text, normalized, idempotencyKey }) => {
        const args: JsonObject = {
          seat: "builder-a",
          text,
          idempotencyKey,
          from: "gym",
          sender: "orchestrator",
        };
        const caller = world.as(principal);
        const accepted = replyOf(await caller.run("sendMessage", args));
        const messageId = stringAt(accepted, "messageId");
        const row = replyOf(await world.run("deliveryStatus", { messageId }));
        const repeat = replyOf(await caller.run("sendMessage", args));
        return { accepted, row, repeat, messageId, spelling, normalized };
      }),
    );
    for (const { accepted, row, repeat, messageId, spelling, normalized } of receipts) {
      expect(accepted.state, spelling).toBe("queued");
      expect(row, spelling).toMatchObject({
        messageId,
        sender: spelling,
        recipient: "builder-a",
        text: `${spelling}: ${normalized}`,
        state: "queued",
        attempts: 0,
      });
      expect(repeat, spelling).toEqual(accepted);
    }
    expect(outbox(world)).toHaveLength(calls.length);
  });
});

describe("sendMessage's recipients and repeats", () => {
  test("a recipient the daemon tracks, or has declared, is accepted", async () => {
    const world = harness();
    const refusal = refusalOf(await world.run("sendMessage", { seat: "reviewer-b", text: "anyone there" }));
    expect(refusal).toEqual({ code: "UNKNOWN_SEAT", reason: "unknown seat: reviewer-b" });
    expect(outbox(world)).toEqual([]);
    const { process } = await world.features.spawnSeat("builder-a");
    process.exit({ code: 0, signal: undefined });
    await settle();
    expect(world.features.seats.isAlive(builder)).toBe(false);
    expect(replyOf(await world.run("sendMessage", { seat: "builder-a", text: "to a dead seat" })).state).toBe(
      "queued",
    );
    await world.run("declare", { seat: "reviewer-b", provider: "codex", workDir: "/home/m/y" });
    expect(replyOf(await world.run("sendMessage", { seat: "reviewer-b", text: "to a template" })).state).toBe(
      "queued",
    );
  });
});

describe("sendMessage's size bound", () => {
  test("only nonblank text fitting 64 KiB after stamping and escaping is queued", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    const blank = refusalOf(await world.run("sendMessage", { seat: "builder-a", text: "   " }));
    expect(blank.code).toBe("MALFORMED");
    expect(outbox(world)).toEqual([]);
    const atBound = replyOf(
      await world.run("sendMessage", { seat: "builder-a", text: "a".repeat(TEXT_AT_BOUND) }),
    );
    expect(atBound.state).toBe("queued");
    const refusal = refusalOf(
      await world.run("sendMessage", { seat: "builder-a", text: "a".repeat(TEXT_PAST_BOUND) }),
    );
    expect(refusal).toEqual({
      code: "MALFORMED",
      reason: "message too large: the stamped text takes 65537 bytes, at most 65536 fit",
    });
    expect(outbox(world)).toHaveLength(1);
    const quotes = refusalOf(
      await world.run("sendMessage", { seat: "builder-a", text: '"'.repeat(QUOTES_PAST_BOUND) }),
    );
    expect(quotes.code).toBe("MALFORMED");
    expect(outbox(world)).toHaveLength(1);
    const spaced = `word \n\n ${"word    ".repeat(SPACED_WORDS)}`;
    expect(spaced.length).toBeGreaterThan(STAMPED_TEXT_BOUND);
    expect(replyOf(await world.run("sendMessage", { seat: "builder-a", text: spaced })).state).toBe("queued");
  });
});

describe("sendMessage's largest messages", () => {
  test("a key deduplicates up to its bound and is refused past it, and an escaped key with the largest accepted message fits one reply", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    const refusal = refusalOf(
      await world.run("sendMessage", {
        seat: "builder-a",
        text: "hi there",
        idempotencyKey: "k".repeat(KEY_PAST_BOUND),
      }),
    );
    expect(refusal).toEqual({
      code: "MALFORMED",
      reason: "idempotencyKey too large: it takes 1025 bytes, at most 1024 fit",
    });
    expect(outbox(world)).toEqual([]);
    const longest = { seat: "builder-a", text: "hi there", idempotencyKey: "k".repeat(KEY_BOUND_BYTES) };
    const first = replyOf(await world.run("sendMessage", longest));
    const repeat = replyOf(await world.run("sendMessage", longest));
    expect(first.state).toBe("queued");
    expect(repeat.messageId).toBe(first.messageId);
    expect(outbox(world)).toHaveLength(1);
    // Every quote is escaped on the wire, and the row carries the text twice: as text and normalized.
    const accepted = replyOf(
      await world.run("sendMessage", {
        seat: "builder-a",
        text: '"'.repeat(QUOTES_AT_BOUND),
        idempotencyKey: "\\".repeat(ESCAPED_KEY_LENGTH),
      }),
    );
    const row = replyOf(await world.run("deliveryStatus", { messageId: stringAt(accepted, "messageId") }));
    expect(jsonStringBytes(stringAt(row, "text"))).toBe(STAMPED_TEXT_BOUND);
    expect(encodeFrame(buildOkFrame(row)).ok).toBe(true);
  });
});

test("deliveryStatus exposes the full wire row, with nulls for missing failure, check and routing evidence", async () => {
  const world = harness();
  const base = queuedRow();
  const failed = {
    state: "failed",
    attempts: 2,
    failureReason: "modal-held",
    baselineBytes: 4096,
    priorMatches: 1,
    idempotencyKey: "k-9",
    updatedAt: 1500,
  } as const;
  const unverifiable = {
    state: "unverifiable",
    attempts: 1,
    baselineBytes: 4096,
    updatedAt: 181_000,
    lastCheck: "transcript-unreadable",
  } as const;
  for (const [messageId, fields] of [
    ["message-9", failed],
    ["message-10", {}],
    ["message-11", unverifiable],
  ] as const) {
    world.features.deliveries.insert({ ...base, messageId, ...fields });
    const row = replyOf(await world.run("deliveryStatus", { messageId }));
    expect(row, messageId).toEqual({
      messageId,
      sender: "gym",
      recipient: "builder-a",
      text: "gym: hello there",
      normalizedHash: "gym: hello there",
      state: "queued",
      attempts: 0,
      priorMatches: 0,
      enqueuedAt: 1000,
      updatedAt: 1000,
      baselineBytes: null,
      idempotencyKey: null,
      failureReason: null,
      lastCheck: null,
      route: null,
      failureKind: null,
      waitsFor: null,
      ...fields,
    });
  }
});
