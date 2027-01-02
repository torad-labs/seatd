import { expect, test } from "bun:test";
import { settled } from "./_acp-background-turn-world.ts";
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
  type SteerWorld,
  startTurn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";
import { openHandoffOf } from "./acp-open-handoff.policy.ts";

/*
 * When a message seatd sent to an `agy` seat counts as taken. The sender is told `entered` from the record the bridge
 * writes, so these read that record: it is written when `agy`'s transcript shows it read that very message, or when
 * `agy` answers its request with the turn's end, and nothing is called taken that `agy` may never have had. The reads
 * are in the shape `agy` writes them, its note with the time included.
 */

const STOPPED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const INTERNAL_ERROR: AgentAnswer = { kind: "refused", message: "Internal error" };
/** Long enough for a test to write a read after the bridge has taken the answer in. */
const LATE_READ_SETTLE_MS = 400;

/** What a conversation opened afterwards, with nothing of this one, is told of it. */
function laterHandoff(world: SteerWorld): string {
  const jsonl = world.harness.transcriptLines.join("\n");
  const fresh = { resumeId: "s-1", agySessionId: "agy-sess-1", lastSyncedUuid: null, isResumed: false };
  return openHandoffOf(jsonl, fresh).pendingHandoff?.text ?? "";
}

test("a read that could be another prompt's takes no message, so a failed turn stays uncertain", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const second = Promise.withResolvers<AgentAnswer>();
  const third = Promise.withResolvers<AgentAnswer>();
  const agy = createSteerableAgy(firstPrompt, (index) => {
    if (index === SECOND) {
      return second.promise;
    }
    return third.promise;
  });
  const world = await startTurn(agy, { firstPrompt });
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

  // The message "1", and a late read of another message, whose note holds a 1.
  const short = await standaloneInbox({ canSeeReads: false, words: "1" });
  agyReads(short.world, 1);
  await Bun.sleep(REPLY_SETTLE_MS);
  const afterTheLateRead = removals(short.world);
  short.submitted.resolve(INTERNAL_ERROR);
  try {
    await waitUntil(() => removals(short.world).length > 0, "the short message's verdict");
  } finally {
    await close(short.world);
  }
  expect(JSON.stringify(readStepOf(short.world.agy, 1))).toContain("1");
  expect(afterTheLateRead).toEqual([]);
  expect(removals(short.world)).toEqual(["inbox_unconfirmed"]);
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

test("a stopped standalone message enters later history exactly when its own read is witnessed", async () => {
  const decisions = [
    ["written before stop", {}, STOPPED, "inbox_entered", true],
    ["seen after stop", { readSettleMs: LATE_READ_SETTLE_MS }, STOPPED, "inbox_entered", true],
    ["unwatched", { canSeeReads: false }, STOPPED, "inbox_unconfirmed", false],
    ["watched but never read", { canSeeReads: true }, STOPPED, "inbox_unconfirmed", false],
  ] as const;
  for (const [label, options, answer, verdict, inHistory] of decisions) {
    const { world, submitted } = await standaloneInbox(options);
    if (label === "written before stop") {
      world.wakeup.write(readStepOf(world.agy, SECOND));
    }
    submitted.resolve(answer);
    try {
      if (label === "seen after stop") {
        await waitUntil(() => desktopResults(world) === SECOND, "the stopped turn's end");
        agyReads(world, SECOND);
      }
      await waitUntil(() => removals(world).length > 0, label);
    } finally {
      await close(world);
    }
    expect(removals(world), label).toEqual([verdict]);
    expect(promptCalls(world.agy), label).toHaveLength(SECOND);
    expect(laterHandoff(world).includes(WORDS), label).toBe(inHistory);
  }
});

for (const scenario of [
  { name: "is stopped", answer: STOPPED, expected: "inbox_unconfirmed" },
  { name: "finishes", answer: END, expected: "absorbed_mid_turn" },
]) {
  test(`messages given in a running turn that agy shows no read of are settled only once that turn ${scenario.name}`, async () => {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const agy = createSteerableAgy(firstPrompt, () => END);
    const world = await startTurn(agy, { firstPrompt, readSettleMs: REPLY_SETTLE_MS });
    submit(world);
    submit(world, { uuid: B, words: "A second note" });
    await waitUntil(() => promptCalls(agy).length === THIRD);
    await settled(world);
    const before = [...removals(world), ...removals(world, B)];
    firstPrompt.resolve(scenario.answer);
    await waitUntil(() => removals(world).length > 0 && removals(world, B).length > 0);
    await close(world);

    expect(before).toEqual([]);
    expect(removals(world)).toEqual([scenario.expected]);
    expect(removals(world, B)).toEqual([scenario.expected]);
  });
}

test("a stop leaves uncertain each message agy shows no read of, and only the one it read is handed on", async () => {
  const { world, submitted } = await standaloneInbox({ readSettleMs: REPLY_SETTLE_MS });
  submit(world, { uuid: B, words: "A second note" });
  await waitUntil(() => promptCalls(world.agy).length === THIRD);
  submitted.resolve(STOPPED);
  await waitUntil(() => removals(world).length > 0 && removals(world, B).length > 0);
  await close(world);

  expect(removals(world)).toEqual(["inbox_unconfirmed"]);
  expect(removals(world, B)).toEqual(["inbox_unconfirmed"]);

  const read = await standaloneInbox();
  read.world.wakeup.write(readStepOf(read.world.agy, SECOND));
  read.submitted.resolve(STOPPED);
  try {
    await waitUntil(() => removals(read.world).length > 0, "the stopped turn with a read");
    // The same agent answers the next request with 'cancelled' too, but never reads its words.
    submit(read.world, { uuid: B, words: "Do not hand this on" });
    await waitUntil(() => removals(read.world, B).length > 0, "the stopped turn without a read");
  } finally {
    await close(read.world);
  }
  expect(removals(read.world)).toEqual(["inbox_entered"]);
  expect(removals(read.world, B)).toEqual(["inbox_unconfirmed"]);
  const handoff = laterHandoff(read.world);
  expect(handoff).toContain(WORDS);
  expect(handoff).not.toContain("Do not hand this on");
});
