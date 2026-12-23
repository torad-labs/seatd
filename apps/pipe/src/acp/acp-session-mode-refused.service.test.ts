import { expect, test } from "bun:test";
import { letSessionRun, scriptedAgy, startingInTurn, turnResults, userLine } from "./_acp-config-scene.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A mode the person chose while `agy` was being opened, which that `agy` refuses once a message has begun on it. Desktop
 * was told the mode is set, so the message is not finished in the mode before: that `agy` is closed at the refusal,
 * though it is well, and the message is given to one opened in the chosen mode.
 */

/** An `agy` the test lets open and then refuse `plan`; it holds a prompt until the test, or its close, answers it. */
function refusingPlanAgy(): {
  agy: ReturnType<typeof createFakeAgy>;
  opened: PromiseWithResolvers<void>;
  refusal: PromiseWithResolvers<void>;
  answered: PromiseWithResolvers<AcpAnswer>;
} {
  const opened = Promise.withResolvers<void>();
  const refusal = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy(async (method, params): Promise<AcpAnswer> => {
    if (method === "session/resume") {
      await opened.promise;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_mode" && params.modeId === "plan") {
      await refusal.promise;
      return { kind: "refused", code: -32_602, message: "plan is disabled here" };
    }
    if (method === "session/prompt") {
      return answered.promise;
    }
    return { kind: "result", result: {} };
  });
  const close = (): void => {
    answered.resolve({ kind: "ended" });
    agy.connection.close();
  };
  return { agy: { ...agy, connection: { ...agy.connection, close } }, opened, refusal, answered };
}

test("a message begun on an agy that then refuses the mode chosen as it opened runs in that mode on the next one", async () => {
  const first = scriptedAgy();
  const { agy, opened, refusal, answered } = refusingPlanAgy();
  const next = scriptedAgy();
  const harness = createSessionHarness({ argv: ["--permission-mode=bypassPermissions"], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, agy, next]), stdin.iterable);
  const isAsked = (method: string, modeId?: string): boolean =>
    agy.calls.some((call) => call.method === method && call.params.modeId === modeId);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);
  // A reconnect opens `agy` again outside the message queue, so a message can begin before that open is over.
  first.endAt("session/resume");
  stdin.push(controlLine("reconnect", { subtype: "mcp_reconnect" }));
  await waitUntil(() => isAsked("session/resume"), "the open");
  stdin.push(controlLine("restrict", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => findControlReply(harness.emitted, "restrict") !== undefined);
  opened.resolve();
  await waitUntil(() => isAsked("session/set_mode", "plan"), "the mode asked of agy");
  stdin.push(userLine("begun"));
  await waitUntil(() => isAsked("session/prompt"), "the message given");
  refusal.resolve();
  await letSessionRun();
  // Left running, `agy` would finish the message now.
  answered.resolve({ kind: "result", result: { stopReason: "end_turn", usage: { inputTokens: 1 } } });
  await waitUntil(() => turnResults(harness.emitted).length > 0, "the message's result");
  stdin.end();
  await running;
  expect(findControlReply(harness.emitted, "reconnect")).toMatchObject({
    response: { subtype: "error", error: "agy did not take permission mode plan: plan is disabled here" },
  });
  const given = next.calls.filter(
    ({ method }) => method === "session/set_mode" || method === "session/prompt",
  );
  expect(given.map((call) => [call.method, call.params.modeId])).toEqual([
    ["session/set_mode", "plan"],
    ["session/prompt", undefined],
  ]);
  const results = turnResults(harness.emitted).map((line) => [line.user_message_uuid, line.is_error]);
  expect(results).toEqual([["begun", false]]);
});
