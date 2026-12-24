import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import type { FakeAgy } from "./_acp-fake-connection.ts";
import {
  commandHook,
  type HookAnswer,
  type HookResponder,
  settingsOf,
  userLine,
} from "./_acp-hooks-scene.ts";
import {
  CANCELLED,
  done,
  LOST,
  methodsOf,
  promptsOf,
  resultsOf,
  scriptedAgy,
  startReopenScene,
  stopped,
  TURN_END,
} from "./_acp-stop-reopen-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";

/*
 * Send now as a message sent at priority "now" while `agy` is opened again to be given a lost turn's prompt again, with
 * a mode change queued and its UserPromptSubmit hooks deciding (`acp-hook-admission.service.ts`, `queuedStopMode`): as
 * with a live `agy`, the hooks run under the queued mode and, once they allow it, stop the turn the mode waits on —
 * here the turn being resent — so the message runs next under the mode; a hook that blocks leaves the turn alone.
 */

const HOOK = "/state/prompt-hook.sh";
const SETTINGS: JsonRecord = settingsOf([["UserPromptSubmit", [commandHook(HOOK)]]]);
const FIRST = userLine("u-1", "first task");
const NOW_PROMPT = "urgent task";
const NOW = userLine("u-now", NOW_PROMPT, { priority: "now" });

/** A hook that lets the turn's own first prompt through and answers `answer` for the urgent one. */
function urgentAnswer(answer: () => HookAnswer): HookResponder {
  return (payload: JsonRecord): HookAnswer => {
    if (payload.prompt === NOW_PROMPT) {
      return answer();
    }
    return {};
  };
}

function sendMode(
  scene: { readonly stdin: { push(line: string | JsonRecord): void } },
  id: string,
  mode: string,
): void {
  scene.stdin.push(controlLine(id, { subtype: "set_permission_mode", mode }));
}

/** What came of the urgent message: the prompts the reopened `agy` was given, and what Desktop was sent. */
interface UrgentRun {
  readonly next: FakeAgy;
  readonly emitted: readonly JsonRecord[];
}

/** Whether each prompt `agy` was given told it to plan and change nothing. */
function plansOf(agy: FakeAgy): readonly unknown[] {
  return agy.calls.filter((call) => call.method === "prompt").map((call) => call.params.isPlan);
}

/** When the urgent message's hooks allow it: there are none, at once, or only once the reopen is under way. */
type Allows = "no hooks" | "at once" | "late";

/** The urgent message comes during a reopen, under `modes` queued before it, and its hooks allow it. */
async function urgentDuringReopen(allows: Allows, modes: readonly string[]): Promise<UrgentRun> {
  const first = scriptedAgy(() => LOST);
  const opens = Promise.withResolvers<void>();
  const next = scriptedAgy(() => TURN_END, { opens: opens.promise });
  const gate = Promise.withResolvers<void>();
  const begun = Promise.withResolvers<void>();
  const late = (): HookAnswer => {
    begun.resolve();
    return { until: gate.promise };
  };
  const answers = {
    "no hooks": {},
    "at once": { [HOOK]: urgentAnswer(() => ({})) },
    late: { [HOOK]: urgentAnswer(late) },
  };
  const hooks = { settings: SETTINGS, answers: answers[allows] };
  const scene = startReopenScene([first, next], { first: FIRST, ...(allows !== "no hooks" && { hooks }) });
  await scene.reopening;
  for (const mode of modes) {
    sendMode(scene, mode, mode);
  }
  scene.stdin.push(NOW);
  if (allows === "late") {
    await begun.promise;
    gate.resolve();
    await Bun.sleep(1);
  }
  opens.resolve();
  const { emitted } = scene.harness;
  await waitUntil(() => resultsOf(emitted).length > 1, "both messages' results");
  await waitUntil(
    () => modes.every((mode) => findControlReply(emitted, mode) !== undefined),
    "modes answered",
  );
  scene.stdin.end();
  await scene.running;
  return { next, emitted };
}

test("a priority now message its hooks allow during a reopen stops the resent turn before it is given again, and runs under a queued mode", async () => {
  for (const [allows, modes] of [
    ["at once", ["plan"]],
    ["no hooks", ["plan"]],
    ["late", ["plan"]],
    ["late", []],
  ] as const) {
    const label = `${allows}, ${modes.length} modes queued`;
    const { next, emitted } = await urgentDuringReopen(allows, modes);
    expect(promptsOf(next), label).toEqual([expect.stringContaining(NOW_PROMPT)]);
    expect(resultsOf(emitted), label).toEqual([stopped("u-1"), done("u-now")]);
    expect(plansOf(next), label).toEqual([modes.length > 0]);
    for (const mode of modes) {
      expect(findControlReply(emitted, mode), label).toMatchObject({ response: { subtype: "success" } });
    }
  }
});

test("hooks that block a priority now message during a reopen leave the resent turn running; the mode follows it", async () => {
  const first = scriptedAgy(() => LOST);
  const opens = Promise.withResolvers<void>();
  const next = scriptedAgy(() => TURN_END, { opens: opens.promise });
  const blocked = JSON.stringify({ decision: "block", reason: "No." });
  const scene = startReopenScene([first, next], {
    first: FIRST,
    hooks: { settings: SETTINGS, answers: { [HOOK]: urgentAnswer(() => ({ stdout: blocked })) } },
  });
  await scene.reopening;
  sendMode(scene, "plan", "plan");
  scene.stdin.push(NOW);
  opens.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "both messages' results");
  await waitUntil(() => findControlReply(scene.harness.emitted, "plan") !== undefined, "the mode answered");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(next)).toEqual([expect.stringContaining("first task")]);
  expect(resultsOf(scene.harness.emitted)).toEqual([done("u-1"), done("u-now")]);
  expect(plansOf(next)).toEqual([false]);
});

test("hooks that allow once the reopened agy has the resent prompt cancel that turn there, and the message runs next", async () => {
  const first = scriptedAgy(() => LOST);
  const opens = Promise.withResolvers<void>();
  const resent = Promise.withResolvers<AgentAnswer>();
  const next = scriptedAgy(
    async (prompt): Promise<AgentAnswer> => {
      if (prompt === 1) {
        return await resent.promise;
      }
      return TURN_END;
    },
    { opens: opens.promise },
  );
  const gate = Promise.withResolvers<void>();
  const scene = startReopenScene([first, next], {
    first: FIRST,
    hooks: { settings: SETTINGS, answers: { [HOOK]: urgentAnswer(() => ({ until: gate.promise })) } },
  });
  await scene.reopening;
  sendMode(scene, "plan", "plan");
  scene.stdin.push(NOW);
  opens.resolve();
  await waitUntil(() => promptsOf(next).length === 1, "the resent prompt given");
  gate.resolve();
  await waitUntil(() => methodsOf(next).includes("stop"), "agy told to cancel the resent turn");
  resent.resolve(CANCELLED);
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "both messages' results");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(next)).toEqual([
    expect.stringContaining("first task"),
    expect.stringContaining(NOW_PROMPT),
  ]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1"), done("u-now")]);
});

test("hooks begun before agy was lost with a queued mode change still stop the resent turn when they allow during the reopen", async () => {
  const dies = Promise.withResolvers<void>();
  const first = scriptedAgy(async (): Promise<AgentAnswer> => {
    await dies.promise;
    return LOST;
  });
  const opens = Promise.withResolvers<void>();
  const next = scriptedAgy(() => TURN_END, { opens: opens.promise });
  const gate = Promise.withResolvers<void>();
  const begun = Promise.withResolvers<void>();
  const scene = startReopenScene([first, next], {
    first: FIRST,
    hooks: {
      settings: SETTINGS,
      answers: {
        [HOOK]: urgentAnswer(() => {
          begun.resolve();
          return { until: gate.promise };
        }),
      },
    },
  });
  await waitUntil(() => promptsOf(first).length === 1, "the first agy given the prompt");
  scene.stdin.push(userLine("u-2", "later task", { priority: "later" }));
  sendMode(scene, "plan", "plan");
  scene.stdin.push(NOW);
  await begun.promise;
  dies.resolve();
  await scene.reopening;
  gate.resolve();
  await Bun.sleep(1);
  opens.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 2, "the messages' results");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(next)).toEqual([
    expect.stringContaining("later task"),
    expect.stringContaining(NOW_PROMPT),
  ]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1"), done("u-2"), done("u-now")]);
});
