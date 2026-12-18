import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { INITIALIZE, userLine } from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Where a message sent at priority "now" goes in the queue while nothing runs and nothing queued before it is a
 * barrier (`priorityNowPlaceOf`), on the real translator with only its edges faked: ahead of the first message still
 * waiting, and behind the requests queued before that message, which keep their place.
 */

const MODEL_ARG = "--model=claude-antigravity--gem-4-neon";
const TURN_END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };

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
    .filter((call) => call.method === "session/prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

test("with nothing running, a message sent now goes ahead of the first message waiting, behind a request before it that is no barrier", async () => {
  const opens = Promise.withResolvers<void>();
  const agy = createFakeAgy(async (method) => {
    if (method === "session/new") {
      await opens.promise;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return TURN_END;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: [MODEL_ARG], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  // `initialize` holds the queue while `agy` opens; no message is taken and no turn runs.
  stdin.push(INITIALIZE);
  await waitUntil(() => agy.calls.some((call) => call.method === "session/new"), "agy asked to open");
  // A rename is served in its turn from the queue and is neither a change of mode nor of model or effort.
  stdin.push(controlLine("rename-1", { subtype: "rename_session", title: "Renamed first" }));
  stdin.push(userLine("u-waiting", "the waiting task"));
  stdin.push(userLine("u-now", "the urgent task", { priority: "now" }));
  // Answered at once, so every line before it was read while the queue was still held.
  stdin.push(controlLine("version-1", { subtype: "get_binary_version" }));
  await waitUntil(() => findControlReply(harness.emitted, "version-1") !== undefined, "the lines read");
  opens.resolve();
  await waitUntil(() => answeredOf(harness.emitted).includes("u-waiting"), "the waiting message's result");
  stdin.end();
  await running;
  expect(promptsOf(agy)).toEqual([
    expect.stringContaining("the urgent task"),
    expect.stringContaining("the waiting task"),
  ]);
  expect(answeredOf(harness.emitted)).toEqual(["version-1", "init-1", "rename-1", "u-now", "u-waiting"]);
});
