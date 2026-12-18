import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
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
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";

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

function modeIdsOf(
  calls: readonly { readonly method: string; readonly params: JsonRecord }[],
): readonly unknown[] {
  return calls.filter((call) => call.method === "session/set_mode").map((call) => call.params.modeId);
}

test("a priority now message with hooks and a queued mode during a reopen stops the resent turn, and runs under that mode", async () => {
  const first = scriptedAgy(() => LOST);
  const opens = Promise.withResolvers<void>();
  const next = scriptedAgy(() => TURN_END, { opens: opens.promise });
  const scene = startReopenScene([first, next], {
    first: FIRST,
    hooks: { settings: SETTINGS, answers: { [HOOK]: urgentAnswer(() => ({})) } },
  });
  await scene.reopening;
  sendMode(scene, "plan", "plan");
  scene.stdin.push(NOW);
  opens.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "both messages' results");
  await waitUntil(() => findControlReply(scene.harness.emitted, "plan") !== undefined, "the mode answered");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(next)).toEqual([expect.stringContaining(NOW_PROMPT)]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1"), done("u-now")]);
  expect(findControlReply(scene.harness.emitted, "plan")).toMatchObject({
    response: { subtype: "success" },
  });
  expect(modeIdsOf(next.calls).at(-1)).toBe("plan");
});

test("a priority now message without hooks and a queued mode during a reopen stops the resent turn", async () => {
  const first = scriptedAgy(() => LOST);
  const opens = Promise.withResolvers<void>();
  const next = scriptedAgy(() => TURN_END, { opens: opens.promise });
  const scene = startReopenScene([first, next], { first: FIRST });
  await scene.reopening;
  sendMode(scene, "plan", "plan");
  scene.stdin.push(NOW);
  opens.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "both messages' results");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(next)).toEqual([expect.stringContaining(NOW_PROMPT)]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1"), done("u-now")]);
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
  expect(methodsOf(next).lastIndexOf("session/set_mode")).toBeGreaterThan(
    methodsOf(next).indexOf("session/prompt"),
  );
});

test("hooks that allow during a reopen stop the resent turn before it is given again, and the message runs next", async () => {
  const first = scriptedAgy(() => LOST);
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
  await scene.reopening;
  sendMode(scene, "plan", "plan");
  scene.stdin.push(NOW);
  await begun.promise;
  gate.resolve();
  await Bun.sleep(1);
  opens.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "both messages' results");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(next)).toEqual([expect.stringContaining(NOW_PROMPT)]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1"), done("u-now")]);
});

test("hooks that allow once the reopened agy has the resent prompt cancel that turn there, and the message runs next", async () => {
  const first = scriptedAgy(() => LOST);
  const opens = Promise.withResolvers<void>();
  const resent = Promise.withResolvers<AcpAnswer>();
  const next = scriptedAgy(
    async (prompt): Promise<AcpAnswer> => {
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
  await waitUntil(() => methodsOf(next).includes("session/cancel"), "agy told to cancel the resent turn");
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

test("hooks that allow during a reopen stop the resent turn with no mode change queued", async () => {
  const first = scriptedAgy(() => LOST);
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
  await scene.reopening;
  scene.stdin.push(NOW);
  await begun.promise;
  gate.resolve();
  await Bun.sleep(1);
  opens.resolve();
  await waitUntil(() => resultsOf(scene.harness.emitted).length > 1, "both messages' results");
  scene.stdin.end();
  await scene.running;
  expect(promptsOf(next)).toEqual([expect.stringContaining(NOW_PROMPT)]);
  expect(resultsOf(scene.harness.emitted)).toEqual([stopped("u-1"), done("u-now")]);
});

test("hooks begun before agy was lost with a queued mode change still stop the resent turn when they allow during the reopen", async () => {
  const dies = Promise.withResolvers<void>();
  const first = scriptedAgy(async (): Promise<AcpAnswer> => {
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
  scene.stdin.push(userLine("u-2", "later task"));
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
