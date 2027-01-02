import { expect, test } from "bun:test";
import { type AgentReply, askOf } from "./_acp-fake-connection.ts";
import {
  createSteerableAgy,
  PEER_ORIGIN,
  promptCalls,
  type SteerWorld,
  startTurn,
  UNSTEERED_WAIT_MS,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";

/*
 * A person who types while a tool permission card is open, instead of answering it, is never held behind it: the card
 * is denied and their message goes into the running turn at once. A message from an agent, or one the person asked to
 * send later, leaves the person's card open and waits for their answer.
 */

const END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const WORDS = "Skip that, use the staging copy instead";
const CALL = "perm-1";

async function openPermissionCard(world: SteerWorld): Promise<void> {
  world.agy.emit(askOf({ toolCallId: CALL, title: "rm -rf build", kind: "execute" }));
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "control_request"));
}

const cases: readonly {
  readonly name: string;
  readonly line: JsonRecord;
  /** What `agy` is told about its card, the cards Desktop is told to close, and the prompts `agy` has. */
  readonly expected: {
    readonly answer: AgentReply["decision"] | undefined;
    readonly cardsClosed: number;
    readonly prompts: number;
  };
}[] = [
  {
    name: "the person types a message: the card is denied and the message goes in",
    line: { priority: "next" },
    expected: { answer: "refuse", cardsClosed: 1, prompts: 2 },
  },
  {
    name: "the person queues a message for later: the card stays open",
    line: { priority: "later" },
    expected: { answer: undefined, cardsClosed: 0, prompts: 1 },
  },
  {
    name: "a peer agent sends a message: the card stays open",
    line: { priority: "next", origin: PEER_ORIGIN },
    expected: { answer: undefined, cardsClosed: 0, prompts: 1 },
  },
  {
    name: "a seatd inbox message arrives: the card stays open",
    line: { priority: "next", seatdInbox: true },
    expected: { answer: undefined, cardsClosed: 0, prompts: 1 },
  },
];

test("only a typed message for this turn replaces an open permission card and reaches agy", async () => {
  for (const scenario of cases) {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const agy = createSteerableAgy(firstPrompt, () => END);
    const world = await startTurn(agy, { firstPrompt });
    await openPermissionCard(world);

    world.stdin.push({
      type: "user",
      uuid: "u-typed",
      message: { role: "user", content: WORDS },
      ...scenario.line,
    });
    await waitUntil(() => promptCalls(agy).length === scenario.expected.prompts, scenario.name);
    await Bun.sleep(UNSTEERED_WAIT_MS);
    const observed = {
      answer: agy.replies.find((reply) => reply.id === CALL)?.decision,
      cardsClosed: world.harness.emitted.filter((line) => line.type === "control_cancel_request").length,
      prompts: promptCalls(agy).length,
    };
    const lastPrompt = JSON.stringify(promptCalls(agy).at(-1)?.prompt);
    firstPrompt.resolve(END);
    world.stdin.end();
    await world.running;

    expect(observed, scenario.name).toEqual(scenario.expected);
    expect(lastPrompt.includes(WORDS), scenario.name).toBe(scenario.expected.prompts === 2);
  }
});
