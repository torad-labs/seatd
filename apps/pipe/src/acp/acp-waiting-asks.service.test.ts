import { expect, test } from "bun:test";
import { ELICITATION_PARAMS } from "./_acp-agent-surface-rows.ts";
import {
  emitPlannerReply,
  emitText,
  type HeldPollWorld,
  startHeldPollReply,
  waitQuiet,
} from "./_acp-end-turn-helpers.ts";
import { controlLine, createFakeAgy, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import { minimalSessionState } from "./_acp-wakeup-detach-harness.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { moveTurn } from "./acp-turn-phase.service.ts";
import { holdAsk } from "./acp-waiting-asks.service.ts";
import { createWakeupCoordinator } from "./acp-wakeup.service.ts";

/*
 * What `agy` asks while a turn's end is being written (`acp-waiting-asks.service.ts`), here while the last look at its
 * transcript is held open: Desktop reads it after the words `agy` said before it, and `agy` always gets an answer.
 */

const REPLY = "Suite started.";
const WORDS = "Now I need your word.";
const ASK_ID = 41;
const OPTIONS = [{ optionId: "allow", kind: "allow_once", name: "Allow" }];
const CANCELLED_ASK = { outcome: { outcome: "cancelled" } };

function askLeave(world: HeldPollWorld): void {
  const toolCall = { toolCallId: "ask-1", title: "run_command", kind: "execute" };
  world.agy.emit({
    jsonrpc: "2.0",
    id: ASK_ID,
    method: "session/request_permission",
    params: { toolCall, options: OPTIONS },
  });
}

function askQuestion(world: HeldPollWorld): void {
  world.agy.emit({
    jsonrpc: "2.0",
    id: ASK_ID,
    method: "elicitation/create",
    params: { ...ELICITATION_PARAMS, toolCallId: "ask-1" },
  });
}

/** What Desktop was shown of `agy`'s words and cards, and the turns' ends, in order. */
function shown(world: HeldPollWorld): readonly string[] {
  return world.harness.emitted.flatMap((line: JsonRecord) => {
    if (line.type === "control_request") {
      return [`card ${stringField(recordField(line, "request"), "tool_name") ?? "?"}`];
    }
    if (line.type === "result") {
      return ["result"];
    }
    const text = stringField(recordField(recordField(line, "event"), "delta"), "text");
    if (text !== undefined) {
      return [text];
    }
    return [];
  });
}

function answersOf(world: HeldPollWorld): readonly unknown[] {
  return world.agy.replies
    .filter(({ id }) => id === ASK_ID)
    .map((reply) => "result" in reply && reply.result);
}

/** A turn whose end is held open, in which `agy` says it goes on and then asks. */
async function askedAsTurnEnds(ask: (world: HeldPollWorld) => void): Promise<HeldPollWorld> {
  const world = await startHeldPollReply("");
  emitPlannerReply(world.wakeup, REPLY);
  await world.wakeup.pollStarted;
  emitText(world.agy, WORDS);
  ask(world);
  await waitQuiet(world.harness, world.agy);
  return world;
}

const ASKS: readonly { readonly what: string; ask(world: HeldPollWorld): void }[] = [
  { what: "leave to run a call", ask: askLeave },
  { what: "a question", ask: askQuestion },
];

for (const { what, ask } of ASKS) {
  test(`${what} asked as a turn ends is shown after the words before it`, async () => {
    const world = await askedAsTurnEnds(ask);
    expect(shown(world)).not.toContain(expect.stringContaining("card"));
    world.wakeup.releasePoll();
    await waitUntil(() => shown(world).some((line) => line.startsWith("card")), "the card");
    expect(shown(world)).toEqual([REPLY, "result", WORDS, expect.stringContaining("card ")]);
    expect(answersOf(world)).toEqual([]);
    world.stdin.end();
    world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await world.running;
    expect(answersOf(world)).toHaveLength(1);
  });

  test(`${what} agy withdraws before it was shown is never shown, and agy is answered`, async () => {
    const world = await askedAsTurnEnds(ask);
    world.agy.emit({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: ASK_ID } });
    await waitUntil(() => answersOf(world).length === 1, "agy answered");
    world.wakeup.releasePoll();
    await waitUntil(() => shown(world).includes(WORDS), "the words shown");
    world.stdin.end();
    world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await world.running;
    expect(shown(world)).not.toContain(expect.stringContaining("card"));
    expect(answersOf(world)).toHaveLength(1);
  });
}

for (const { what, ask } of ASKS) {
  test(`${what} asked after a Stop of the turn that runs is refused and never shown`, async () => {
    const world = await startHeldPollReply("");
    world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
    await waitUntil(
      () => findControlReply(world.harness.emitted, "stop-1") !== undefined,
      "the Stop answered",
    );
    ask(world);
    await waitUntil(() => answersOf(world).length === 1, "agy answered");
    world.firstPrompt.resolve({ kind: "result", result: { stopReason: "cancelled" } });
    world.wakeup.releasePoll();
    world.stdin.end();
    await world.running;
    expect(shown(world).filter((line) => line.startsWith("card"))).toEqual([]);
    expect(answersOf(world)).toHaveLength(1);
  });
}

test("a Stop refuses what agy asked and was not shown yet, as it does an open card", async () => {
  const world = await askedAsTurnEnds(askLeave);
  world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(world.harness.emitted, "stop-1") !== undefined, "the Stop answered");
  expect(answersOf(world)).toEqual([CANCELLED_ASK]);
  world.wakeup.releasePoll();
  world.stdin.end();
  world.firstPrompt.resolve({ kind: "result", result: { stopReason: "cancelled" } });
  await world.running;
  expect(shown(world).filter((line) => line.startsWith("card"))).toEqual([]);
  expect(answersOf(world)).toHaveLength(1);
});

test("what a lost agy asked and was not shown yet is never shown", async () => {
  const world = await askedAsTurnEnds(askLeave);
  world.agy.closeIncoming();
  await waitUntil(() => answersOf(world).length === 1, "agy answered");
  world.wakeup.releasePoll();
  await waitUntil(() => shown(world).includes(WORDS), "the words shown");
  world.stdin.end();
  world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await world.running;
  expect(shown(world).filter((line) => line.startsWith("card"))).toEqual([]);
});

for (const { what, ask } of ASKS) {
  test(`${what} asked after a Stop, as the turn's end is written, is refused and never shown`, async () => {
    const world = await askedAsTurnEnds(() => undefined);
    world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
    await waitUntil(
      () => findControlReply(world.harness.emitted, "stop-1") !== undefined,
      "the Stop answered",
    );
    ask(world);
    await waitUntil(() => answersOf(world).length === 1, "agy answered");
    world.wakeup.releasePoll();
    world.stdin.end();
    world.firstPrompt.resolve({ kind: "result", result: { stopReason: "cancelled" } });
    await world.running;
    expect(shown(world).filter((line) => line.startsWith("card"))).toEqual([]);
    expect(answersOf(world)).toHaveLength(1);
  });
}

test("what agy says after it asked is shown after the card", async () => {
  const world = await askedAsTurnEnds(askLeave);
  emitText(world.agy, "Meanwhile.");
  await waitQuiet(world.harness, world.agy);
  world.wakeup.releasePoll();
  await waitUntil(() => shown(world).includes("Meanwhile."), "the later words");
  expect(shown(world)).toEqual([REPLY, "result", WORDS, "card Bash", "Meanwhile."]);
  world.stdin.end();
  world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await world.running;
});

test("what agy asked as a turn ended with no result, its message given back, is still asked", () => {
  const harness = createSessionHarness({
    argv: [],
    agy: createFakeAgy(() => ({ kind: "result", result: {} })),
  });
  const state = minimalSessionState(harness.deps);
  state.wakeup = createWakeupCoordinator(state);
  const heard: string[] = [];
  const ask = {
    requestId: ASK_ID,
    ask: (): void => {
      heard.push("asked");
    },
    refuse: (): void => {
      heard.push("refused");
    },
  };
  moveTurn(state, "answered");
  expect(holdAsk(state, ask)).toBe(true);
  moveTurn(state, "told-ended");
  state.wakeup.onUserTurnEnded({ isAnswered: false });
  state.wakeup.onUserTurnEnded();
  expect(heard).toEqual(["asked"]);
  expect(holdAsk(state, ask)).toBe(false);
});
