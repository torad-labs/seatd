import { expect, test } from "bun:test";
import type { FakeAgy } from "./_acp-fake.ts";
import {
  createSteerableAgy,
  PEER_ORIGIN,
  PERMISSION_REFUSAL,
  promptCalls,
  type SteerWorld,
  startTurn,
  UNSTEERED_WAIT_MS,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, JsonValue } from "./acp.types.ts";

/*
 * `agy` takes no message while a tool permission card is open. The person typing instead of answering is never held
 * behind it: the card is denied and their message goes into the running turn at once. A message from an agent, or one
 * the person asked to send later, leaves the person's card open and waits for their answer.
 */

const PERMISSION_RPC_ID = 55;
const END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const WORDS = "Skip that, use the staging copy instead";
/** The first turn, the message agy turned away, and the same message given again. */
const FIRST_REFUSED_AGAIN = 3;
const DENIED: JsonRecord = { outcome: { outcome: "selected", optionId: "deny" } };

interface AnsweringAgy extends FakeAgy {
  readonly answers: Map<JsonValue, JsonRecord>;
}

function createAnsweringAgy(
  firstPrompt: PromiseWithResolvers<AcpAnswer>,
  later: (index: number) => AcpAnswer = (): AcpAnswer => END,
): AnsweringAgy {
  const base = createSteerableAgy(firstPrompt, later);
  const answers = new Map<JsonValue, JsonRecord>();
  const respond = (id: JsonValue, result: JsonRecord): boolean => {
    answers.set(id, result);
    return true;
  };
  return { ...base, answers, connection: { ...base.connection, respond } };
}

async function openPermissionCard(world: SteerWorld): Promise<void> {
  world.agy.emit({
    jsonrpc: "2.0",
    id: PERMISSION_RPC_ID,
    method: "session/request_permission",
    params: {
      sessionId: "agy-sess-1",
      toolCall: { toolCallId: "perm-1", title: "rm -rf build", kind: "execute" },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "deny", kind: "reject_once", name: "Deny" },
      ],
    },
  });
  await waitUntil(() => world.harness.emitted.some((line) => line.type === "control_request"));
}

const cases: readonly {
  readonly name: string;
  readonly line: JsonRecord;
  /** What `agy` is told about its card, the cards Desktop is told to close, and the prompts `agy` has. */
  readonly expected: {
    readonly answer: JsonRecord | undefined;
    readonly cardsClosed: number;
    readonly prompts: number;
  };
}[] = [
  {
    name: "the person types a message: the card is denied and the message goes in",
    line: { priority: "next" },
    expected: { answer: DENIED, cardsClosed: 1, prompts: 2 },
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

for (const scenario of cases) {
  test(`a tool permission card is open and ${scenario.name}`, async () => {
    const firstPrompt = Promise.withResolvers<AcpAnswer>();
    const agy = createAnsweringAgy(firstPrompt);
    const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
    await openPermissionCard(world);

    world.stdin.push({
      type: "user",
      uuid: "u-typed",
      message: { role: "user", content: WORDS },
      ...scenario.line,
    });
    await waitUntil(() => promptCalls(agy).length === scenario.expected.prompts);
    await Bun.sleep(UNSTEERED_WAIT_MS);
    const observed = {
      answer: agy.answers.get(PERMISSION_RPC_ID),
      cardsClosed: world.harness.emitted.filter((line) => line.type === "control_cancel_request").length,
      prompts: promptCalls(agy).length,
    };
    const lastPrompt = JSON.stringify(promptCalls(agy).at(-1)?.prompt);
    firstPrompt.resolve(END);
    world.stdin.end();
    await world.running;

    expect(observed).toEqual(scenario.expected);
    expect(lastPrompt.includes(WORDS)).toBe(scenario.expected.prompts === 2);
  });
}

test("agy refuses the message because it has not yet taken the deny: the message comes back and arrives once", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createAnsweringAgy(firstPrompt, (index) => {
    if (index === 2) {
      return PERMISSION_REFUSAL;
    }
    return END;
  });
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
  await openPermissionCard(world);

  world.stdin.push({
    type: "user",
    uuid: "u-typed",
    priority: "next",
    message: { role: "user", content: WORDS },
  });
  await waitUntil(() => promptCalls(agy).length === 2);
  firstPrompt.resolve(END);
  await waitUntil(() => world.harness.emitted.filter((line) => line.type === "result").length === 2);
  world.stdin.end();
  await world.running;

  const carrying = promptCalls(agy).filter((call) => JSON.stringify(call.prompt).includes(WORDS));
  expect(agy.answers.get(PERMISSION_RPC_ID)).toEqual(DENIED);
  expect(carrying).toHaveLength(2);
  expect(promptCalls(agy)).toHaveLength(FIRST_REFUSED_AGAIN);
});
