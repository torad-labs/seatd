import { expect, test } from "bun:test";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { INITIALIZE, userLine } from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Where a message sent at priority "now" goes in the queue while nothing runs and nothing queued before it is a
 * barrier (`priorityNowPlaceOf`), on the real translator with only its edges faked: ahead of the first message still
 * waiting, and behind the requests queued before that message, which keep their place. Send now on a waiting message
 * reads the same place, so pressed on one behind another waiting message it is applied and that message goes first.
 */

const MODEL_ARG = "--model=claude-antigravity--gem-4-neon";
const TURN_END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };

/** What Desktop was answered, in order: each request by its id, each message's result by the message's uuid. */
function answeredOf(emitted: readonly JsonRecord[]): readonly (string | undefined)[] {
  return emitted.flatMap((line) => {
    if (line.type === "result") {
      return [stringField(line, "user_message_uuid")];
    }
    if (line.type === "control_response") {
      return [stringField(recordField(line, "response"), "request_id")];
    }
    return [];
  });
}

/** The words of each prompt `agy` was given. */
function promptsOf(agy: FakeAgy): readonly string[] {
  return agy.calls
    .filter((call) => call.method === "prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

/** A session whose `initialize` holds the queue while `agy` opens, until `open`: no message is taken, no turn runs. */
interface HeldOpen {
  readonly agy: FakeAgy;
  readonly harness: SessionHarness;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
  open(): void;
}

async function heldOpenOf(): Promise<HeldOpen> {
  const opens = Promise.withResolvers<void>();
  const agy = createFakeAgy(async (method) => {
    if (method === "open") {
      await opens.promise;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return TURN_END;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: [MODEL_ARG], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(INITIALIZE);
  await waitUntil(() => agy.calls.some((call) => call.method === "open"), "agy asked to open");
  return { agy, harness, stdin, running, open: opens.resolve };
}

/** The outcome Desktop reads from the answer to Send now `requestId`. */
function outcomeOf(emitted: readonly JsonRecord[], requestId: string): string | undefined {
  const response = recordField(findControlReply(emitted, requestId), "response");
  return stringField(recordField(response, "response"), "outcome");
}

test("with nothing running, a message sent now goes ahead of the first message waiting, behind a request before it that is no barrier", async () => {
  const { agy, harness, stdin, running, open } = await heldOpenOf();
  // A rename is served in its turn from the queue and is neither a change of mode nor of model or effort.
  stdin.push(controlLine("rename-1", { subtype: "rename_session", title: "Renamed first" }));
  stdin.push(userLine("u-waiting", "the waiting task", { priority: "later" }));
  stdin.push(userLine("u-now", "the urgent task", { priority: "now" }));
  // Answered at once, so every line before it was read while the queue was still held.
  stdin.push(controlLine("version-1", { subtype: "get_binary_version" }));
  await waitUntil(() => findControlReply(harness.emitted, "version-1") !== undefined, "the lines read");
  open();
  await waitUntil(() => answeredOf(harness.emitted).includes("u-waiting"), "the waiting message's result");
  stdin.end();
  await running;
  expect(promptsOf(agy)).toEqual([
    expect.stringContaining("the urgent task"),
    expect.stringContaining("the waiting task"),
  ]);
  expect(answeredOf(harness.emitted)).toEqual(["version-1", "init-1", "rename-1", "u-now", "u-waiting"]);
});

test("with nothing running, Send now on a message waiting behind another is applied, and agy is given it first", async () => {
  const { agy, harness, stdin, running, open } = await heldOpenOf();
  stdin.push(userLine("u-1", "the first task", { priority: "later" }));
  stdin.push(userLine("u-2", "the second task"));
  stdin.push(
    controlLine(
      "send-now-1",
      wireObject([
        ["subtype", "update_queued_message"],
        ["message_uuid", "u-2"],
        ["priority", "now"],
      ]),
    ),
  );
  // Send now is answered at once, while the queue is still held.
  await waitUntil(() => findControlReply(harness.emitted, "send-now-1") !== undefined, "Send now answered");
  open();
  await waitUntil(
    () => answeredOf(harness.emitted).filter((id) => id?.startsWith("u-")).length > 1,
    "both results",
  );
  stdin.end();
  await running;
  expect(outcomeOf(harness.emitted, "send-now-1")).toBe("applied");
  expect(promptsOf(agy)).toEqual([
    expect.stringContaining("the second task"),
    expect.stringContaining("the first task"),
  ]);
  expect(answeredOf(harness.emitted)).toEqual(["send-now-1", "init-1", "u-2", "u-1"]);
});
