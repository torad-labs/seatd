import { expect, test } from "bun:test";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type SessionHarness,
} from "./_acp-fake.ts";
import type { FakeAgy } from "./_acp-fake-connection.ts";
import { INITIALIZE, userLine } from "./_acp-hooks-scene.ts";
import { done, MODEL_ARG, promptsOf, resultsOf, scriptedAgy, TURN_END } from "./_acp-stop-reopen-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Where a message sent at priority "now" goes in the queue while nothing runs and nothing queued before it is a
 * barrier (`priorityNowPlaceOf`), on the real translator with only its edges faked: ahead of the first message still
 * waiting, and behind the requests queued before that message, which keep their place. Send now on a waiting message
 * reads the same place, so pressed on one behind another waiting message it is applied and that message goes first.
 */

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

interface HeldOpen {
  readonly agy: FakeAgy;
  readonly harness: SessionHarness;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
  open(): void;
}

async function heldOpenOf(): Promise<HeldOpen> {
  const opens = Promise.withResolvers<void>();
  const agy = scriptedAgy(() => TURN_END, { opens: opens.promise });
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

test("both forms of Send now pass waiting messages but not a preceding request while agy opens", async () => {
  for (const [form, first, urgent, barrier, preceding, outcome] of [
    [
      "priority",
      ["u-waiting", "the waiting task"],
      ["u-now", "the urgent task"],
      "version-1",
      ["rename-1"],
      undefined,
    ],
    ["promotion", ["u-1", "the first task"], ["u-2", "the second task"], "send-now-1", [], "applied"],
  ] as const) {
    const { agy, harness, stdin, running, open } = await heldOpenOf();
    const isNew = form === "priority";
    if (isNew) {
      stdin.push(controlLine("rename-1", { subtype: "rename_session", title: "Renamed first" }));
    }
    stdin.push(userLine(first[0], first[1], { priority: "later" }));
    if (isNew) {
      stdin.push(userLine(urgent[0], urgent[1], { priority: "now" }));
      stdin.push(controlLine(barrier, { subtype: "get_binary_version" }));
    } else {
      stdin.push(userLine(urgent[0], urgent[1]));
      stdin.push(
        controlLine(
          barrier,
          wireObject([
            ["subtype", "update_queued_message"],
            ["message_uuid", urgent[0]],
            ["priority", "now"],
          ]),
        ),
      );
    }
    await waitUntil(() => findControlReply(harness.emitted, barrier) !== undefined, form);
    expect(promptsOf(agy), form).toEqual([]);
    expect(outcomeOf(harness.emitted, barrier), form).toBe(outcome);
    open();
    await waitUntil(() => resultsOf(harness.emitted).length > 1, "both results");
    stdin.end();
    await running;
    expect(promptsOf(agy), form).toEqual([
      expect.stringContaining(urgent[1]),
      expect.stringContaining(first[1]),
    ]);
    expect(resultsOf(harness.emitted), form).toEqual([done(urgent[0]), done(first[0])]);
    expect(answeredOf(harness.emitted), form).toEqual([barrier, "init-1", ...preceding, urgent[0], first[0]]);
  }
});
