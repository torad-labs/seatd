import { expect, test } from "bun:test";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateEnvelope } from "./_acp-fake.ts";
import { B, close, desktopResults, END, removals, SECOND, submit, THIRD } from "./_acp-inbox-scene.ts";
import { promptCalls, readStepOf, startTurn } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";

/*
 * A seatd message's read is looked for in the `agy` conversation the message was given to. When `agy` loses a
 * conversation and the bridge opens another, the new one counts its steps from the start again and holds none of the
 * prompts given to the old one, so neither the old one's step numbers nor its unread prompts may hide a read here.
 */

const NOT_FOUND_CODE = -32_004;
const FOURTH = 4;
const OLD_CONVERSATION_STEP = 900;
const LOST: AcpAnswer = { kind: "ended" };

/** An `agy` that lost its conversation: it refuses to take it back and opens another, each with its own name. */
function createReplacingAgy(answers: (index: number) => Promise<AcpAnswer> | AcpAnswer): FakeAgy {
  let opened = 0;
  let prompts = 0;
  return createFakeAgy((method, _params, self) => {
    if (method === "session/resume") {
      return { kind: "refused", code: NOT_FOUND_CODE, message: "session not found" };
    }
    if (method === "session/new") {
      opened += 1;
      return { kind: "result", result: { ...ROSTER_RESULT, sessionId: `agy-sess-${opened}` } };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    prompts += 1;
    if (prompts === 1) {
      self.emit(
        updateEnvelope({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Suite started." },
        }),
      );
    }
    return answers(prompts);
  });
}

test("in a conversation agy opened in place of a long one, whose steps count from the start again, an inbox message is taken when agy reads it", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const typedTurn = Promise.withResolvers<AcpAnswer>();
  const inboxTurn = Promise.withResolvers<AcpAnswer>();
  const asked = [firstPrompt, typedTurn, inboxTurn] as const;
  const agy = createReplacingAgy((index) => asked[index - 1]?.promise ?? END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true, canSeeReads: false });
  world.wakeup.emit({ ...readStepOf(agy, 1), stepIndex: OLD_CONVERSATION_STEP });
  firstPrompt.resolve(LOST);
  await waitUntil(() => desktopResults(world) === 1);
  world.stdin.push({ type: "user", uuid: "u-3", message: { role: "user", content: "Now the linux suite" } });
  await waitUntil(() => promptCalls(agy).length === SECOND);
  world.wakeup.emit({ ...readStepOf(agy, SECOND), stepIndex: 1 });
  typedTurn.resolve(END);
  await waitUntil(() => desktopResults(world) === SECOND);
  submit(world);
  await waitUntil(() => promptCalls(agy).length === THIRD);
  world.wakeup.emit({ ...readStepOf(agy, THIRD), stepIndex: SECOND });
  let whileHeldOpen: readonly (string | undefined)[] = [];
  try {
    await waitUntil(() => removals(world).length > 0, "its verdict while agy holds the request");
    whileHeldOpen = removals(world);
  } finally {
    inboxTurn.resolve(END);
    await close(world);
  }

  expect(whileHeldOpen).toEqual(["inbox_entered"]);
});

test("a message given to the conversation agy lost does not make doubtful the read of one with the same words in the new conversation", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const lostWithIt = Promise.withResolvers<AcpAnswer>();
  const typedTurn = Promise.withResolvers<AcpAnswer>();
  const inboxTurn = Promise.withResolvers<AcpAnswer>();
  const asked = [firstPrompt, lostWithIt, typedTurn, inboxTurn] as const;
  const agy = createReplacingAgy((index) => asked[index - 1]?.promise ?? END);
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  firstPrompt.resolve(END);
  await waitUntil(() => desktopResults(world) === 1);
  submit(world, { words: "ok" });
  await waitUntil(() => promptCalls(agy).length === SECOND);
  lostWithIt.resolve(LOST);
  await waitUntil(() => desktopResults(world) === SECOND);
  world.stdin.push({ type: "user", uuid: "u-3", message: { role: "user", content: "Now the linux suite" } });
  await waitUntil(() => promptCalls(agy).length === THIRD);
  typedTurn.resolve(END);
  await waitUntil(() => desktopResults(world) === THIRD);
  submit(world, { uuid: B, words: "ok" });
  await waitUntil(() => promptCalls(agy).length === FOURTH);
  world.wakeup.emit(readStepOf(agy, FOURTH));
  let whileHeldOpen: readonly (string | undefined)[] = [];
  try {
    await waitUntil(() => removals(world, B).length > 0, "its verdict while agy holds the request");
    whileHeldOpen = removals(world, B);
  } finally {
    inboxTurn.resolve(END);
    await close(world);
  }

  expect(whileHeldOpen).toEqual(["inbox_entered"]);
  expect(removals(world)).toEqual(["inbox_unconfirmed"]);
});
