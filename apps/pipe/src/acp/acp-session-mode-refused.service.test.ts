import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import { letSessionRun, scriptedAgy, startingInTurn, turnResults, userLine } from "./_acp-config-scene.ts";
import { assistantTexts, emitText } from "./_acp-end-turn-helpers.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpSessionDeps } from "./acp.types.ts";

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

interface Begun extends ReturnType<typeof refusingPlanAgy> {
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
  /** The `agy` opened in place of the one that refuses. */
  readonly next: ReturnType<typeof scriptedAgy>;
}

/** The message `begun` is on an `agy` that was asked to take `plan` and has not answered yet. */
async function begunBeforeRefusal(edges: Partial<AcpSessionDeps> = {}): Promise<Begun> {
  const first = scriptedAgy();
  const refusing = refusingPlanAgy();
  const { agy, opened } = refusing;
  const next = scriptedAgy();
  const harness = createSessionHarness({ argv: ["--permission-mode=bypassPermissions"], agy: first });
  const stdin = createLineStream();
  const deps = { ...startingInTurn(harness, [first, agy, next]), ...edges };
  const running = runAgyDesktop(deps, stdin.iterable);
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
  return { ...refusing, harness, stdin, running, next };
}

const FINISHED: AcpAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: { inputTokens: 1 } },
};

test("a message begun on an agy that then refuses the mode chosen as it opened runs in that mode on the next one", async () => {
  const { refusal, answered, harness, stdin, running, next } = await begunBeforeRefusal();
  refusal.resolve();
  await letSessionRun();
  // Left running, `agy` would finish the message now.
  answered.resolve(FINISHED);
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

const DROP = "\n⚠ UNAVAILABLE (code 503): no backend\n";
const NEWER_DROP = "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n";

test("a turn waiting to go on past a backend drop ends when its agy refuses the mode, and never goes on in the old one", async () => {
  const clock = manualPipeTimer();
  const scene = await begunBeforeRefusal({ canRetryAgyDrops: true, turnTimer: clock });
  const { agy, refusal, answered, harness, stdin, running } = scene;
  emitText(agy, DROP);
  answered.resolve(FINISHED);
  await waitUntil(() => clock.pending() > 0, "the wait");
  refusal.resolve();
  await waitUntil(() => turnResults(harness.emitted).length > 0, "the message's result");
  expect(clock.pending()).toBe(0);
  expect(agy.calls.filter((call) => call.method === "session/prompt")).toHaveLength(1);
  const results = turnResults(harness.emitted).map((line) => [line.user_message_uuid, line.is_error]);
  expect(results).toEqual([["begun", true]]);
  expect(assistantTexts(harness.emitted)).toEqual([DROP]);
  stdin.end();
  await running;
});

test("the notice of a dropped call is shown though its agy is closed for refusing the mode before it answers", async () => {
  const scene = await begunBeforeRefusal({ canRetryAgyDrops: true, turnTimer: manualPipeTimer() });
  const { agy, refusal, harness, stdin, running } = scene;
  emitText(agy, DROP);
  await letSessionRun();
  refusal.resolve();
  await waitUntil(() => turnResults(harness.emitted).length > 0, "the message's result");
  const results = turnResults(harness.emitted).map((line) => [line.user_message_uuid, line.is_error]);
  expect(results).toEqual([["begun", true]]);
  expect(assistantTexts(harness.emitted)).toEqual([DROP]);
  stdin.end();
  await running;
});

test("a turn cut off in its wait says the newer notice in its result, as it shows it", async () => {
  const clock = manualPipeTimer();
  const scene = await begunBeforeRefusal({ canRetryAgyDrops: true, turnTimer: clock });
  const { agy, refusal, answered, harness, stdin, running } = scene;
  emitText(agy, DROP);
  answered.resolve(FINISHED);
  await waitUntil(() => clock.pending() > 0, "the wait");
  emitText(agy, NEWER_DROP);
  await letSessionRun();
  refusal.resolve();
  await waitUntil(() => turnResults(harness.emitted).length > 0, "the message's result");
  expect(assistantTexts(harness.emitted)).toEqual([NEWER_DROP]);
  expect(turnResults(harness.emitted).map((line) => line.result)).toEqual([NEWER_DROP.trim()]);
  stdin.end();
  await running;
});
