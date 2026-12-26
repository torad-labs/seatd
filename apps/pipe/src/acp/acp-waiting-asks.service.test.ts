import { expect, test } from "bun:test";
import { choiceQuestion, commandAsk } from "./_acp-agent-surface-rows.ts";
import {
  emitPlannerReply,
  emitText,
  type HeldPollWorld,
  startHeldPollReply,
  waitQuiet,
} from "./_acp-end-turn-helpers.ts";
import { controlLine, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import { minimalSessionState } from "./_acp-wakeup-detach-harness.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { moveTurn } from "./acp-turn-phase.service.ts";
import { holdAsk, UNANSWERED } from "./acp-waiting-asks.service.ts";
import { createWakeupCoordinator } from "./acp-wakeup.service.ts";

/*
 * What `agy` asks while a turn's end is being written (`acp-waiting-asks.service.ts`), here while the last look at its
 * transcript is held open: Desktop reads it after the words `agy` said before it, and `agy` always gets an answer.
 */

const REPLY = "Suite started.";
const WORDS = "Now I need your word.";
const ASK_ID = "ask-1";

function askLeave(world: HeldPollWorld): void {
  world.agy.emit(commandAsk(ASK_ID));
}

function askQuestion(world: HeldPollWorld): void {
  world.agy.emit(choiceQuestion(ASK_ID));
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

/** Whether `agy` was told of what it asked that nobody will answer it, each time it was told anything. */
function answersOf(world: HeldPollWorld): readonly boolean[] {
  return world.agy.replies
    .filter(({ id }) => id === ASK_ID)
    .map((reply) => reply.decision !== "allow" && reply.text === UNANSWERED);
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

test("a held card stays between the words around it, after the previous turn's result", async () => {
  for (const [what, ask, card, after] of [
    ["permission", askLeave, "card Bash", []],
    ["question", askQuestion, "card AskUserQuestion", []],
    ["later text", askLeave, "card Bash", ["Meanwhile."]],
  ] as const) {
    const world = await askedAsTurnEnds(ask);
    expect(
      shown(world).filter((line) => line.startsWith("card")),
      what,
    ).toEqual([]);
    for (const text of after) {
      emitText(world.agy, text);
      await waitQuiet(world.harness, world.agy);
    }
    world.wakeup.releasePoll();
    const expected = [REPLY, "result", WORDS, card, ...after];
    await waitUntil(() => shown(world).length >= expected.length, `${what}: the card`);
    expect(shown(world), what).toEqual(expected);
    expect(answersOf(world), what).toEqual([]);
    world.stdin.end();
    world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await world.running;
    expect(answersOf(world), what).toEqual([true]);
  }
});

test("a held request that agy withdraws, or that is lost with it, is never shown", async () => {
  for (const [what, ask, isLost] of [
    ["leave withdrawn", askLeave, false],
    ["question withdrawn", askQuestion, false],
    ["agent lost", askLeave, true],
  ] as const) {
    const world = await askedAsTurnEnds(ask);
    if (isLost) {
      world.agy.closeIncoming();
      await waitUntil(() => answersOf(world).length === 1, `${what}: agy answered`);
    } else {
      world.agy.emit({ kind: "withdrawn", id: ASK_ID });
      await waitUntil(() => world.agy.isHeard(), `${what}: read`);
    }
    world.wakeup.releasePoll();
    await waitUntil(() => shown(world).includes(WORDS), "the words shown");
    world.stdin.end();
    world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await world.running;
    expect(
      shown(world).filter((line) => line.startsWith("card")),
      what,
    ).toEqual([]);
  }
});

test("Stop cancels held and subsequent requests without a card, during the turn or its final poll", async () => {
  for (const [phase, ask] of [
    ["running", askLeave],
    ["running", askQuestion],
    ["held", askLeave],
    ["finalizing", askLeave],
    ["finalizing", askQuestion],
  ] as const) {
    const label = `${phase}: ${ask.name}`;
    let world: HeldPollWorld;
    if (phase === "running") {
      world = await startHeldPollReply("");
    } else if (phase === "held") {
      world = await askedAsTurnEnds(ask);
    } else {
      world = await askedAsTurnEnds(() => undefined);
    }
    world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
    await waitUntil(
      () => findControlReply(world.harness.emitted, "stop-1") !== undefined,
      "the Stop answered",
    );
    if (phase !== "held") {
      ask(world);
      await waitUntil(() => answersOf(world).length === 1, `${label}: agy answered`);
    }
    expect(answersOf(world), label).toEqual([true]);
    const cancelled = { kind: "result", result: { stopReason: "cancelled" } } as const;
    if (phase === "running") {
      world.firstPrompt.resolve(cancelled);
    }
    world.wakeup.releasePoll();
    world.stdin.end();
    if (phase !== "running") {
      world.firstPrompt.resolve(cancelled);
    }
    await world.running;
    expect(
      shown(world).filter((line) => line.startsWith("card")),
      label,
    ).toEqual([]);
    expect(answersOf(world), label).toEqual([true]);
  }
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
    callId: ASK_ID,
    isSubagents: false,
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

test("what a subagent asked as a turn ended is still asked when writing that end fails", async () => {
  let hasFailed = false;
  const world = await startHeldPollReply("", (line) => {
    if (line.type === "result" && !hasFailed) {
      hasFailed = true;
      throw new Error("the end could not be written");
    }
  });
  emitPlannerReply(world.wakeup, REPLY);
  await world.wakeup.pollStarted;
  world.agy.emit({
    kind: "ask",
    id: ASK_ID,
    call: { toolCallId: ASK_ID, name: "run_command", rawInput: wireObject([["CommandLine", "ls"]]) },
    subagent: "conversation-of-a-subagent",
  });
  await waitQuiet(world.harness, world.agy);
  world.wakeup.releasePoll();
  await waitUntil(() => shown(world).includes("card Bash"), "the subagent's card");
  await waitQuiet(world.harness, world.agy);
  expect(hasFailed).toBe(true);
  expect(shown(world).slice(-2)).toEqual(["result", "card Bash"]);
  expect(answersOf(world)).toEqual([]);
  world.stdin.end();
  world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await world.running;
  expect(answersOf(world)).toEqual([true]);
});
