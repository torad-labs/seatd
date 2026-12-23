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

test("deliveryStatus arms after its keyed read and cannot miss a move before or after the request", async () => {
  const world = harness();
  const original = queuedRow();
  const { messageId } = original;
  const { deliveries } = world.features;
  deliveries.insert(original);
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

test("a delivery wait expires with its last durable row", async () => {
  const world = harness();
  const original = queuedRow();
  world.features.deliveries.insert(original);
  const waiting = world.run("deliveryStatus", {
    messageId: original.messageId,
    afterState: "queued",
    timeoutMs: 1,
  });
  await settle();
  world.features.clock.advance(1);
  expect(replyOf(await waiting).state).toBe("queued");
});

describe("sendMessage stamps the sender", () => {
  test("only the authenticated principal decides the stamp, even with sender and from in the frame", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    const forged: JsonObject = {
      seat: "builder-a",
      text: "ship\n  it",
      sender: "orchestrator",
      from: "gym",
    };
    await Promise.all(
      PRIVILEGED_CALLERS.map(async ([principal, spelling]) => {
        const accepted = replyOf(await world.as(principal).run("sendMessage", forged));
        expect(accepted.state, spelling).toBe("queued");
        const messageId = stringAt(accepted, "messageId");
        const row = replyOf(await world.run("deliveryStatus", { messageId }));
        expect(row, spelling).toMatchObject({
          messageId,
          sender: spelling,
          recipient: "builder-a",
          text: `${spelling}: ship it`,
          state: "queued",
          attempts: 0,
        });
      }),
    );
  });
});

describe("sendMessage's recipients and repeats", () => {
  test("a 1 KiB idempotency key deduplicates; one byte more is refused without enqueueing", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    const args = { seat: "builder-a", text: "once only", idempotencyKey: "k".repeat(KEY_BOUND_BYTES) };
    const oversized = { ...args, idempotencyKey: "k".repeat(KEY_PAST_BOUND) };
    expect(refusalOf(await world.run("sendMessage", oversized))).toEqual({
      code: "MALFORMED",
      reason: "idempotencyKey too large: it takes 1025 bytes, at most 1024 fit",
    });
    expect(outbox(world)).toEqual([]);
    const first = replyOf(await world.run("sendMessage", args));
    const second = replyOf(await world.run("sendMessage", args));
    expect(second.messageId).toBe(first.messageId);
    expect(outbox(world)).toHaveLength(1);
  });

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
  test("a stamped text past 64 KiB is MALFORMED and nothing is enqueued; one at the bound is accepted", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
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
  });

  test("the body must contain more than whitespace and is measured after whitespace collapses", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    const blank = refusalOf(await world.run("sendMessage", { seat: "builder-a", text: "   " }));
    expect(blank.code).toBe("MALFORMED");
    expect(outbox(world)).toEqual([]);
    const spaced = `word \n\n ${"word    ".repeat(SPACED_WORDS)}`;
    expect(spaced.length).toBeGreaterThan(STAMPED_TEXT_BOUND);
    expect(replyOf(await world.run("sendMessage", { seat: "builder-a", text: spaced })).state).toBe("queued");
  });
});

describe("sendMessage's largest messages", () => {
  test("the largest message that is accepted reads back in one frame, however it is made", async () => {
    const world = harness();
    await world.features.spawnSeat("builder-a");
    const quotes = refusalOf(
      await world.run("sendMessage", { seat: "builder-a", text: '"'.repeat(QUOTES_PAST_BOUND) }),
    );
    expect(quotes.code).toBe("MALFORMED");
    expect(outbox(world)).toEqual([]);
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

describe("a delivery row", () => {
  test("a row reads back whole, an unset column as null and a failure with its reason", async () => {
    const world = harness();
    world.features.deliveries.insert({
      ...queuedRow(),
      state: "failed",
      attempts: 2,
      failureReason: "modal-held",
      baselineBytes: 4096,
      priorMatches: 1,
      idempotencyKey: "k-9",
      updatedAt: 1500,
    });
    const row = replyOf(await world.run("deliveryStatus", { messageId: "message-9" }));
    expect(row).toEqual({
      messageId: "message-9",
      sender: "gym",
      recipient: "builder-a",
      text: "gym: hello there",
      normalizedHash: "gym: hello there",
      idempotencyKey: "k-9",
      state: "failed",
      attempts: 2,
      failureReason: "modal-held",
      baselineBytes: 4096,
      priorMatches: 1,
      enqueuedAt: 1000,
      updatedAt: 1500,
      lastCheck: null,
      // The seat is not running, so whether the message was typed or handed to a pipe seat is not known.
      route: null,
      failureKind: null,
    });
    world.features.deliveries.insert({ ...queuedRow(), messageId: "message-10" });
    const queued = replyOf(await world.run("deliveryStatus", { messageId: "message-10" }));
    expect(queued.idempotencyKey).toBeNull();
    expect(queued.failureReason).toBeNull();
    expect(queued.baselineBytes).toBeNull();
    expect(queued.lastCheck).toBeNull();

    // An unconfirmed row carries a diagnostic, not a failure.
    world.features.deliveries.insert({
      ...queuedRow(),
      messageId: "message-11",
      state: "unverifiable",
      attempts: 1,
      baselineBytes: 4096,
      updatedAt: 181_000,
      lastCheck: "transcript-unreadable",
    });
    const uncertain = replyOf(await world.run("deliveryStatus", { messageId: "message-11" }));
    expect(uncertain.state).toBe("unverifiable");
    expect(uncertain.failureReason).toBeNull();
    expect(uncertain.lastCheck).toBe("transcript-unreadable");
  });
});
