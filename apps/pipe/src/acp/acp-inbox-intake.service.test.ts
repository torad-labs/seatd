import { expect, test } from "bun:test";
import {
  B,
  close,
  desktopResults,
  END,
  REPLY_SETTLE_MS,
  removals,
  SECOND,
  standaloneInbox,
  submit,
  THIRD,
  WORDS,
} from "./_acp-inbox-scene.ts";
import {
  agyReads,
  createSteerableAgy,
  promptCalls,
  readStepOf,
  STOPPING_REFUSAL,
  type SteerWorld,
  startTurn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";
import { pendingHandoffOf } from "./acp-open-handoff.policy.ts";

/*
 * When a message seatd sent to an `agy` seat counts as taken. The sender is told `entered` from the record the bridge
 * writes, so these read that record: it is written when `agy`'s transcript shows it read that very message, or when
 * `agy` answers its request with the turn's end, and nothing is called taken that `agy` may never have had. The reads
 * are in the shape `agy` writes them, its note with the time included.
 */

const STOPPED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const INTERNAL_ERROR: AcpAnswer = { kind: "refused", code: -32_603, message: "Internal error" };
/** Long enough for a test to write a read after the bridge has taken the answer in. */
const LATE_READ_SETTLE_MS = 400;

/** What a conversation opened afterwards, with nothing of this one, is told of it. */
function laterHandoff(world: SteerWorld): string {
  const jsonl = world.harness.transcriptLines.join("\n");
  const fresh = { resumeId: "s-1", acpSessionId: "agy-sess-1", lastSyncedUuid: null, isResumed: false };
  return pendingHandoffOf(jsonl, fresh)?.text ?? "";
}

test("the message 1 is not taken on a late read of another message, whose note holds a 1, nor called entered when agy then fails it", async () => {
  const { world, submitted } = await standaloneInbox({ canSeeReads: false, words: "1" });
  agyReads(world, 1);
  await Bun.sleep(REPLY_SETTLE_MS);
  const afterTheLateRead = removals(world);
  submitted.resolve(INTERNAL_ERROR);
  try {
    await waitUntil(() => removals(world).length > 0, "its verdict");
  } finally {
    await close(world);
  }

  expect(JSON.stringify(readStepOf(world.agy, 1))).toContain("1");
  expect(afterTheLateRead).toEqual([]);
  expect(removals(world)).toEqual(["inbox_unconfirmed"]);
});

test("a read that could be either of two prompts with the same words takes neither, so a failed turn stays uncertain", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const second = Promise.withResolvers<AcpAnswer>();
  const third = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, (index) => {
    if (index === SECOND) {
      return second.promise;
    }
    return third.promise;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  firstPrompt.resolve(END);
  await waitUntil(() => desktopResults(world) === 1);
  // First "ok" ends without its read seen yet, leaving its text still outstanding in this conversation.
  submit(world, { words: "ok" });
  await waitUntil(() => promptCalls(agy).length === SECOND);
  second.resolve(END);
  await waitUntil(() => desktopResults(world) === SECOND);
  submit(world, { uuid: B, words: "ok" });
  await waitUntil(() => promptCalls(agy).length === THIRD);
  agyReads(world, THIRD);
  await Bun.sleep(REPLY_SETTLE_MS);
  const afterAmbiguousRead = removals(world, B);
  third.resolve(INTERNAL_ERROR);
  try {
    await waitUntil(() => removals(world, B).length > 0, "its verdict");
  } finally {
    await close(world);
  }

  expect(afterAmbiguousRead).toEqual([]);
  expect(removals(world)).toEqual(["inbox_entered"]);
  expect(removals(world, B)).toEqual(["inbox_unconfirmed"]);
  expect(promptCalls(agy)).toHaveLength(THIRD);
});

test("a message that starts a turn of its own enters when agy reads it, while agy still holds its request open", async () => {
  const { world, submitted } = await standaloneInbox();
  agyReads(world, SECOND);
  let whileHeldOpen: readonly (string | undefined)[] = [];
  try {
    await waitUntil(() => removals(world).length > 0, "its verdict while agy holds the request");
    whileHeldOpen = removals(world);
  } finally {
    submitted.resolve(END);
    await close(world);
  }

  expect(whileHeldOpen).toEqual(["inbox_entered"]);
  expect(removals(world)).toEqual(["inbox_entered"]);
});

test("a message agy read before its own turn was stopped has entered, and a conversation opened later is told its words", async () => {
  const { world, submitted } = await standaloneInbox();
  world.wakeup.write(readStepOf(world.agy, SECOND));
  submitted.resolve(STOPPED);
  try {
    await waitUntil(() => removals(world).length > 0, "its verdict");
  } finally {
    await close(world);
  }

  expect(removals(world)).toEqual(["inbox_entered"]);
  expect(laterHandoff(world)).toContain(WORDS);
});

test("a message whose own turn was stopped enters when agy writes its read only after it answered", async () => {
  const { world, submitted } = await standaloneInbox({ readSettleMs: LATE_READ_SETTLE_MS });
  submitted.resolve(STOPPED);
  try {
    await waitUntil(() => desktopResults(world) === SECOND, "the stopped turn's end");
    agyReads(world, SECOND);
    await waitUntil(() => removals(world).length > 0, "its verdict");
  } finally {
    await close(world);
  }

  expect(removals(world)).toEqual(["inbox_entered"]);
  expect(laterHandoff(world)).toContain(WORDS);
});

test("a message that starts a turn of its own and agy turns away at the door is recorded dropped, not uncertain, and is not handed on as agy's", async () => {
  const { world, submitted } = await standaloneInbox();
  submitted.resolve(STOPPING_REFUSAL);
  try {
    await waitUntil(() => removals(world).length > 0, "its verdict");
  } finally {
    await close(world);
  }

  expect(removals(world)).toEqual(["inbox_rejected"]);
  expect(promptCalls(world.agy)).toHaveLength(SECOND);
  expect(laterHandoff(world)).not.toContain(WORDS);
});

test("where the bridge cannot see what agy reads, a message whose own turn was stopped is uncertain, and its words are not handed on as agy's", async () => {
  const { world, submitted } = await standaloneInbox({ canSeeReads: false });
  submitted.resolve(STOPPED);
  try {
    await waitUntil(() => removals(world).length > 0, "its verdict");
  } finally {
    await close(world);
  }

  expect(removals(world)).toEqual(["inbox_unconfirmed"]);
  expect(laterHandoff(world)).not.toContain(WORDS);
});

test("a message whose own turn was stopped before agy read it is not called entered, and its words are not handed on as agy's", async () => {
  const { world, submitted } = await standaloneInbox();
  submitted.resolve(STOPPED);
  try {
    await waitUntil(() => removals(world).length > 0, "its verdict");
  } finally {
    await close(world);
  }

  expect(removals(world)).toEqual(["inbox_unconfirmed"]);
  expect(laterHandoff(world)).not.toContain(WORDS);
});
