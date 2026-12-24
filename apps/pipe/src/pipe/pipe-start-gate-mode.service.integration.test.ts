import { expect, test } from "bun:test";
import { answerLine, saidLine } from "./_pipe-mode-scene.ts";
import { until } from "./_pipe-scene.ts";
import {
  type AskerScene,
  desktopControl,
  errorAnswer,
  inAskerScene,
  SESSION_SERVER,
  startCall,
} from "./_pipe-start-gate-scene.ts";
import { FABLE_LAUNCH, kept, NEON } from "./_pipe-start-scene.ts";
import { answersRead, callsOn } from "./_pipe-start-seen.ts";

/*
 * A session's `start_session` calls are applied at its word, without asking the user, only while the session is in
 * bypass permissions mode. Desktop asking for bypass is not the program taking it: the mode counts once the program
 * accepts it or says it is in it. A bypass refused, or not answered yet, leaves the starts to be asked about; and a
 * move off bypass counts from the asking, whatever the program answers. A mode asked for in a way no answer can be
 * told to be its own (without an id, or under an id the program still owes another answer for) counts as refused.
 */

const BYPASS = "bypassPermissions";

/** Desktop's `set_permission_mode` that names no request id. */
function askedWithoutId(mode: string): string {
  return JSON.stringify({ type: "control_request", request: { subtype: "set_permission_mode", mode } });
}
async function send(scene: AskerScene, line: string): Promise<void> {
  scene.host.send(`${line}\n`);
  await until(() => scene.program.read?.join("").includes(line) === true, `program read ${line}`);
}

async function say(scene: AskerScene, line: string): Promise<void> {
  scene.program.say(line);
  await until(() => scene.seen().includes(line), `Desktop read ${line}`);
}

function modeLine(id: string, mode: string): string {
  return desktopControl(id, { subtype: "set_permission_mode", mode });
}

/** Read the authority on this call's own notice, then close it before the next change of mode. */
async function authority(scene: AskerScene, id: string): Promise<readonly unknown[]> {
  scene.program.say(startCall(id, { model: NEON }));
  await until(
    () => callsOn(scene.seen(), SESSION_SERVER).some((call) => call.requestId === id),
    `Desktop read ${id}`,
  );
  const notices = kept(scene.store, "n").map((notice) => notice.canApply);
  scene.host.send(`${errorAnswer(id, "not started")}\n`);
  await until(() => answersRead(scene.program, id).length === 1, `Desktop answered ${id}`);
  return notices;
}

test("only a program's own announcement or acceptance grants bypass; a refusal never does", async () => {
  for (const [answer, first] of [
    ["error", false],
    ["success", true],
  ] as const) {
    await inAskerScene({ model: FABLE_LAUNCH, mode: "acceptEdits" }, async (scene) => {
      await send(scene, modeLine("mode-1", BYPASS));
      expect(await authority(scene, "pending"), answer).toEqual([false]);
      await say(scene, answerLine("mode-1", answer));
      expect(await authority(scene, "answered"), answer).toEqual([first]);
      if (!first) {
        await say(scene, saidLine(BYPASS));
      }
      expect(await authority(scene, "settled"), answer).toEqual([true]);
      await send(scene, modeLine("mode-2", "plan"));
      await say(scene, answerLine("mode-2", "error"));
      expect(await authority(scene, "restricted"), answer).toEqual([false]);
    });
  }
});

test("asking off a launch bypass withdraws authority before the answer, even on refusal", async () => {
  await inAskerScene({ model: FABLE_LAUNCH, mode: BYPASS }, async (scene) => {
    expect(await authority(scene, "launched")).toEqual([true]);
    await send(scene, modeLine("mode-1", "default"));
    expect(await authority(scene, "pending")).toEqual([false]);
    await say(scene, answerLine("mode-1", "error"));
    expect(await authority(scene, "refused")).toEqual([false]);
  });
});

test("the program can announce bypass without a preceding request", async () => {
  await inAskerScene({ model: FABLE_LAUNCH, mode: "acceptEdits" }, async (scene) => {
    await say(scene, saidLine(BYPASS));
    expect(await authority(scene, "announced")).toEqual([true]);
  });
});

test.each([
  { mode: BYPASS, asked: "default" },
  { mode: "acceptEdits", asked: BYPASS },
])("an unanswerable move from $mode to $asked leaves no bypass authority", async ({ mode, asked }) => {
  for (const source of ["missing id", "occupied id"]) {
    await inAskerScene({ model: FABLE_LAUNCH, mode }, async (scene) => {
      if (source === "missing id") {
        await send(scene, askedWithoutId(asked));
      } else {
        await send(scene, desktopControl("shared-1", { subtype: "get_context_usage" }));
        await send(scene, modeLine("shared-1", asked));
        if (asked === BYPASS) {
          await say(scene, answerLine("shared-1", "success"));
        }
      }
      expect(await authority(scene, "after-change"), source).toEqual([false]);
    });
  }
});
