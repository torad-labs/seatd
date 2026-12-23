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
import { promptsOf } from "./_acp-steer-read-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpSessionDeps } from "./acp.types.ts";

/*
 * A mode the person chose while `agy` was being opened, which that `agy` refuses once a message has begun on it. Desktop
 * was told the mode is set, so the message is not finished in the mode before: that `agy` is closed at the refusal,
 * though it is well, and the message is given to one opened in the chosen mode.
 */

const FINISHED: AcpAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: { inputTokens: 1 } },
};

/** An `agy` the test lets open and then refuse `plan`; it holds a prompt until the test, or its close, answers it. */
function refusingPlanAgy(): {
  agy: ReturnType<typeof createFakeAgy>;
  opened: PromiseWithResolvers<void>;
  refuse(): void;
  /** `agy` finishes the prompt it was given last. */
  finish(): void;
} {
  const opened = Promise.withResolvers<void>();
  const refusal = Promise.withResolvers<void>();
  const prompts: PromiseWithResolvers<AcpAnswer>[] = [];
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
      const prompt = Promise.withResolvers<AcpAnswer>();
      prompts.push(prompt);
      return prompt.promise;
    }
    return { kind: "result", result: {} };
  });
  const finish = (): void => prompts.at(-1)?.resolve(FINISHED);
  const close = (): void => {
    prompts.at(-1)?.resolve({ kind: "ended" });
    agy.connection.close();
  };
  return {
    agy: { ...agy, connection: { ...agy.connection, close } },
    opened,
    refuse: refusal.resolve,
    finish,
  };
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

test("a message begun on an agy that then refuses the mode chosen as it opened runs in that mode on the next one", async () => {
  const { refuse, finish, harness, stdin, running, next } = await begunBeforeRefusal();
  refuse();
  await letSessionRun();
  // Left running, `agy` would finish the message now.
  finish();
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
/** How long a turn waits after its first dropped call before `agy` is asked to go on. */
const FIRST_WAIT_MS = 2000;

test("a turn waiting to go on past a backend drop ends when its agy refuses the mode, and never goes on in the old one", async () => {
  const clock = manualPipeTimer();
  const scene = await begunBeforeRefusal({ canRetryAgyDrops: true, turnTimer: clock });
  const { agy, refuse, finish, harness, stdin, running } = scene;
  emitText(agy, DROP);
  finish();
  await waitUntil(() => clock.pending() > 0, "the wait");
  refuse();
  await waitUntil(() => turnResults(harness.emitted).length > 0, "the message's result");
  expect(clock.pending()).toBe(0);
  expect(promptsOf(agy)).toHaveLength(1);
  const results = turnResults(harness.emitted).map((line) => [line.user_message_uuid, line.is_error]);
  expect(results).toEqual([["begun", true]]);
  expect(assistantTexts(harness.emitted)).toEqual([DROP]);
  stdin.end();
  await running;
});

test("the notice of a dropped call is shown though its agy is closed for refusing the mode before it answers", async () => {
  const scene = await begunBeforeRefusal({ canRetryAgyDrops: true, turnTimer: manualPipeTimer() });
  const { agy, refuse, harness, stdin, running } = scene;
  emitText(agy, DROP);
  await letSessionRun();
  refuse();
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
  const { agy, refuse, finish, harness, stdin, running } = scene;
  emitText(agy, DROP);
  finish();
  await waitUntil(() => clock.pending() > 0, "the wait");
  emitText(agy, NEWER_DROP);
  await letSessionRun();
  refuse();
  await waitUntil(() => turnResults(harness.emitted).length > 0, "the message's result");
  expect(assistantTexts(harness.emitted)).toEqual([NEWER_DROP]);
  expect(turnResults(harness.emitted).map((line) => line.result)).toEqual([NEWER_DROP.trim()]);
  stdin.end();
  await running;
});

/** How the turn ended, as Desktop is told it, and all `agy` was shown to say in it. */
async function endOf({ harness, stdin, running }: Begun): Promise<readonly unknown[]> {
  await waitUntil(() => turnResults(harness.emitted).length > 0, "the message's result");
  stdin.end();
  await running;
  const results = turnResults(harness.emitted).map((line) => [line.is_error, line.stop_reason, line.result]);
  return [...results, assistantTexts(harness.emitted).join("")];
}

test.each([
  ["finish", "refuse"],
  ["refuse", "finish"],
] as const)(
  "a turn ended on a dropped call as agy refuses the mode is no success: %s, then %s",
  async (first, second) => {
    const scene = await begunBeforeRefusal({ canRetryAgyDrops: true, turnTimer: manualPipeTimer() });
    emitText(scene.agy, "Looking.");
    emitText(scene.agy, DROP);
    await letSessionRun();
    scene[first]();
    scene[second]();
    expect(await endOf(scene)).toEqual([[true, null, DROP.trim()], `Looking.${DROP}`]);
  },
);

test("a turn that went on past one dropped call and ends so on the next is no success either", async () => {
  const clock = manualPipeTimer();
  const scene = await begunBeforeRefusal({ canRetryAgyDrops: true, turnTimer: clock });
  emitText(scene.agy, DROP);
  scene.finish();
  await waitUntil(() => clock.pending() > 0, "the wait");
  clock.advance(FIRST_WAIT_MS);
  await waitUntil(() => promptsOf(scene.agy).length === 2, "agy asked to go on");
  emitText(scene.agy, "Looking.");
  emitText(scene.agy, NEWER_DROP);
  await letSessionRun();
  scene.finish();
  scene.refuse();
  expect(await endOf(scene)).toEqual([[true, null, NEWER_DROP.trim()], `Looking.${NEWER_DROP}`]);
});

test("a stopped turn ended on a dropped call as agy refuses the mode is answered as stopped", async () => {
  const scene = await begunBeforeRefusal({ canRetryAgyDrops: true, turnTimer: manualPipeTimer() });
  emitText(scene.agy, "Looking.");
  emitText(scene.agy, DROP);
  scene.stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(scene.harness.emitted, "stop") !== undefined);
  scene.finish();
  scene.refuse();
  expect(await endOf(scene)).toEqual([[true, "cancelled", ""], `Looking.${DROP}`]);
});
