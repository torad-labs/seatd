import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  countOf,
  createSteerableAgy,
  promptCalls,
  type SteerWorld,
  sendSuiteToBackground,
  startTurn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * A person's message never waits behind a control request that is only waiting for the running turn to end, and
 * Desktop's Send now on an `agy` session is answered at once. Desktop asks Send now for a message it already handed
 * over with `update_queued_message` (`message_uuid`, `priority: "now"`) and reads `response.outcome`: `applied` when
 * the message now goes to `agy` ahead of the running turn, `too_late` when there is nothing more to do because `agy`
 * already has it or it is not waiting here. The incident: a turn ran a background command, a message was steered in,
 * Send now was asked for it, and the next message was held until the turn ended, as was the Send now's answer.
 * A request agy does not serve, and a line naming no request Desktop sends, are refused at once and hold nothing.
 */

/** Past the waits' own bound, so a wait that fails says what it never saw instead of the runner timing out first. */
const TEST_TIMEOUT_MS = 15_000;

function message(uuid: string, text: string, priority?: string): JsonRecord {
  return {
    type: "user",
    uuid,
    ...(priority !== undefined && { priority }),
    message: { role: "user", content: text },
  };
}

function sendNow(world: SteerWorld, requestId: string, uuid: string): void {
  changeOf(world, requestId, { uuid, priority: "now" });
}

/** Desktop's request to change when the message `uuid` goes. */
function changeOf(
  world: SteerWorld,
  requestId: string,
  change: { readonly uuid: string; readonly priority: string },
): void {
  world.stdin.push(
    controlLine(
      requestId,
      wireObject([
        ["subtype", "update_queued_message"],
        ["message_uuid", change.uuid],
        ["priority", change.priority],
      ]),
    ),
  );
}

/** The outcome Desktop reads from a Send now's answer, or the error it was refused with. */
function outcomeOf(world: SteerWorld, requestId: string): string | undefined {
  const response = recordField(findControlReply(world.harness.emitted, requestId), "response");
  return stringField(recordField(response, "response"), "outcome") ?? stringField(response, "error");
}

function results(world: SteerWorld): number {
  return countOf(world.harness.emitted, (line) => line.type === "result");
}

function cancels(world: SteerWorld): number {
  return world.agy.calls.filter((call) => call.method === "stop").length;
}

/** `agy` holds every prompt it is given open until the test ends them, as a turn running a long command does. */
function holdingAgy(firstPrompt: PromiseWithResolvers<AgentAnswer>): {
  readonly agy: ReturnType<typeof createSteerableAgy>;
  endAll(answer: AgentAnswer): void;
} {
  const held: PromiseWithResolvers<AgentAnswer>[] = [firstPrompt];
  const agy = createSteerableAgy(firstPrompt, () => {
    const prompt = Promise.withResolvers<AgentAnswer>();
    held.push(prompt);
    return prompt.promise;
  });
  return {
    agy,
    endAll: (answer: AgentAnswer): void => {
      for (const prompt of held) {
        prompt.resolve(answer);
      }
    },
  };
}

async function finish(world: SteerWorld, endAll: (answer: AgentAnswer) => void): Promise<void> {
  endAll({ kind: "result", result: { stopReason: "end_turn" } });
  world.stdin.end();
  await world.running;
}

/** The request's answer, the results seen while the turn ran and the prompt the message after it became. */
interface Dealt {
  readonly reply: JsonRecord | undefined;
  readonly resultsWhileRunning: number;
  readonly prompt: string;
}

/** Sends `subtype` while a turn runs, then a message; resolves once both are dealt with (or the wait gives up). */
async function controlThenMessage(subtype: string): Promise<Dealt> {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const { agy, endAll } = holdingAgy(firstPrompt);
  const world = await startTurn(agy, { firstPrompt });
  sendSuiteToBackground(world);
  world.stdin.push(controlLine("asked-1", { subtype }));
  world.stdin.push(message("u-2", "Also check linux"));
  await waitUntil(
    () => promptCalls(agy).length === 2 && outcomeOf(world, "asked-1") !== undefined,
    "the request answered and the message given to agy while the turn runs",
  );
  const resultsWhileRunning = results(world);
  const reply = recordField(findControlReply(world.harness.emitted, "asked-1"), "response");
  await finish(world, endAll);
  return { reply, resultsWhileRunning, prompt: JSON.stringify(promptCalls(agy)[1]?.prompt) };
}

test(
  "a request that is none of Desktop's, or that agy does not serve, is refused at once mid-turn, and the message after it joins the turn",
  async () => {
    for (const [subtype, code, words] of [
      ["future_desktop_control", undefined, "names no request Claude Desktop sends"],
      ["set_hook_idle", "unsupported_request", "set_hook_idle is not offered on agy"],
    ] as const) {
      const { reply, resultsWhileRunning, prompt } = await controlThenMessage(subtype);

      expect(resultsWhileRunning, subtype).toBe(0);
      expect(reply?.subtype, subtype).toBe("error");
      expect(stringField(reply, "error_code"), subtype).toBe(code);
      expect(stringField(reply, "error"), subtype).toContain(subtype);
      expect(stringField(reply, "error"), subtype).toContain(words);
      expect(prompt, subtype).toContain("Also check linux");
    }
  },
  TEST_TIMEOUT_MS,
);

test(
  "Send now on a message still waiting stops the running turn and the message runs next",
  async () => {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const { agy, endAll } = holdingAgy(firstPrompt);
    const world = await startTurn(agy, { firstPrompt });
    world.stdin.push(message("u-2", "Run this after", "later"));
    sendNow(world, "send-now-1", "u-2");
    await waitUntil(
      () => outcomeOf(world, "send-now-1") !== undefined,
      "Send now answered while the turn runs",
    );
    const outcome = outcomeOf(world, "send-now-1");
    const resultsAtAnswer = results(world);
    await waitUntil(() => cancels(world) === 1, "the running turn stopped for the message");
    firstPrompt.resolve({ kind: "result", result: { stopReason: "cancelled" } });
    await waitUntil(() => promptCalls(agy).length === 2, "the message given to agy once the turn stopped");
    await finish(world, endAll);

    expect(outcome).toBe("applied");
    expect(resultsAtAnswer).toBe(0);
    expect(JSON.stringify(promptCalls(agy)[1]?.prompt)).toContain("Run this after");
  },
  TEST_TIMEOUT_MS,
);

test(
  "Send now on a message this session does not hold is answered too_late at once, with no turn running",
  async () => {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const { agy, endAll } = holdingAgy(firstPrompt);
    const world = await startTurn(agy, { firstPrompt });
    sendNow(world, "unknown-1", "u-404");
    await waitUntil(
      () => outcomeOf(world, "unknown-1") !== undefined,
      "Send now for an unknown message answered",
    );
    firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await waitUntil(() => results(world) === 1, "the turn's result");
    sendNow(world, "idle-1", "u-1");
    world.stdin.push(controlLine("bad-1", { subtype: "update_queued_message", priority: "now" }));
    await waitUntil(
      () => outcomeOf(world, "idle-1") !== undefined && outcomeOf(world, "bad-1") !== undefined,
      "Send now answered while no turn runs",
    );
    await finish(world, endAll);

    expect(outcomeOf(world, "unknown-1")).toBe("too_late");
    expect(outcomeOf(world, "idle-1")).toBe("too_late");
    expect(outcomeOf(world, "bad-1")).toContain("message_uuid");
    expect(cancels(world)).toBe(0);
  },
  TEST_TIMEOUT_MS,
);

test(
  "a waiting message changed to next joins the running turn, changed to later waits for its end, and once agy has it neither changes it",
  async () => {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const { agy, endAll } = holdingAgy(firstPrompt);
    const world = await startTurn(agy, { firstPrompt });
    world.stdin.push(message("u-2", "Run this after", "later"));
    changeOf(world, "still-later", { uuid: "u-2", priority: "later" });
    await waitUntil(() => outcomeOf(world, "still-later") !== undefined, "the message kept for later");
    const givenWhileLater = promptCalls(agy).length;
    changeOf(world, "next-1", { uuid: "u-2", priority: "next" });
    await waitUntil(() => promptCalls(agy).length === 2, "the message given to agy in the running turn");
    const resultsAtDelivery = results(world);
    changeOf(world, "next-2", { uuid: "u-2", priority: "next" });
    changeOf(world, "odd-1", { uuid: "u-2", priority: "soon" });
    await waitUntil(() => outcomeOf(world, "odd-1") !== undefined, "every change answered");
    await finish(world, endAll);

    expect(outcomeOf(world, "still-later")).toBe("applied");
    expect(givenWhileLater).toBe(1);
    expect(outcomeOf(world, "next-1")).toBe("applied");
    expect(resultsAtDelivery).toBe(0);
    expect(JSON.stringify(promptCalls(agy)[1]?.prompt)).toContain("Run this after");
    expect(outcomeOf(world, "next-2")).toBe("too_late");
    expect(outcomeOf(world, "odd-1")).toContain('"now" (Send now), "next" or "later"');
    expect(promptCalls(agy)).toHaveLength(2);
    expect(cancels(world)).toBe(0);
  },
  TEST_TIMEOUT_MS,
);
