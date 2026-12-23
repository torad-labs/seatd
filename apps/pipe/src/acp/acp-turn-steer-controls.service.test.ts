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

/** The prompts `agy` holds once the turn's opening message and the two steered ones reached it. */
const AFTER_TWO_STEERS = 3;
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
  world.stdin.push(
    controlLine(
      requestId,
      wireObject([
        ["subtype", "update_queued_message"],
        ["message_uuid", uuid],
        ["priority", "now"],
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

test(
  "Send now on a message agy was given is answered at once, and the next message joins the running turn",
  async () => {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const { agy, endAll } = holdingAgy(firstPrompt);
    const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
    sendSuiteToBackground(world);
    world.stdin.push(message("u-2", "Also check linux"));
    await waitUntil(() => promptCalls(agy).length === 2, "the first message steered into the turn");
    sendNow(world, "send-now-1", "u-2");
    world.stdin.push(message("u-3", "And the docs"));
    await waitUntil(
      () => promptCalls(agy).length === AFTER_TWO_STEERS && outcomeOf(world, "send-now-1") !== undefined,
      "the second message given to agy and Send now answered while the turn runs",
    );
    const resultsWhileRunning = results(world);
    await finish(world, endAll);

    expect(resultsWhileRunning).toBe(0);
    expect(outcomeOf(world, "send-now-1")).toBe("too_late");
    expect(JSON.stringify(promptCalls(agy)[2]?.prompt)).toContain("And the docs");
    expect(cancels(world)).toBe(0);
  },
  TEST_TIMEOUT_MS,
);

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
  const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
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
  "a request Desktop sends that agy does not serve is refused at once mid-turn, and the message after it joins the turn",
  async () => {
    // Desktop sends `set_hook_idle` on a session switched from Claude Code to agy: the features it reads stay set.
    const { reply, resultsWhileRunning, prompt } = await controlThenMessage("set_hook_idle");

    expect(resultsWhileRunning).toBe(0);
    expect(reply?.subtype).toBe("error");
    expect(stringField(reply, "error_code")).toBe("unsupported_request");
    expect(stringField(reply, "error")).toContain("set_hook_idle is not offered on agy");
    expect(prompt).toContain("Also check linux");
  },
  TEST_TIMEOUT_MS,
);

test(
  "a request naming none Desktop sends is refused at once as a broken line, and the message after it joins the turn",
  async () => {
    const { reply, resultsWhileRunning, prompt } = await controlThenMessage("future_desktop_control");

    expect(resultsWhileRunning).toBe(0);
    expect(reply?.subtype).toBe("error");
    expect(stringField(reply, "error_code")).toBeUndefined();
    expect(stringField(reply, "error")).toContain("future_desktop_control");
    expect(stringField(reply, "error")).toContain("names no request Claude Desktop sends");
    expect(prompt).toContain("Also check linux");
  },
  TEST_TIMEOUT_MS,
);

test(
  "Send now on a message still waiting stops the running turn and the message runs next",
  async () => {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const { agy, endAll } = holdingAgy(firstPrompt);
    const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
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
    const world = await startTurn(agy, { firstPrompt, canSteerTurns: true });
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
