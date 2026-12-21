import { describe, expect, test } from "bun:test";
import { makeFakeChild } from "./_pipe-fake-child.ts";
import { createLocalScene, hasLineWith, SECOND_PID } from "./_pipe-local-control-scene.ts";
import { answerLine, askLine, modesOn, saidLine } from "./_pipe-mode-scene.ts";
import { until } from "./_pipe-scene.ts";
import { desktopControl } from "./_pipe-start-gate-scene.ts";
import { NEON } from "./_pipe-start-scene.ts";
import { INITIALIZE } from "./_pipe-turn-scene.ts";

/*
 * A launcher that keeps no permission-mode watch of its own gives the model-switch controller the program's answers
 * and its stdout instead, and the watch the controller builds for itself must read both: a mode asked for counts by
 * what the program answered, and a mode the program says is its own word. Reading neither, a refused bypass would
 * seed the replacement with authority nobody granted.
 */

const BYPASS = "bypassPermissions";
const SWITCH = "sw-1";

async function modesOfReplacement(outcome: {
  readonly answer: "success" | "error";
  readonly says?: string | undefined;
}): Promise<readonly string[]> {
  const startedArgvs: (readonly string[])[] = [];
  const second = makeFakeChild(SECOND_PID);
  const scene = await createLocalScene({
    callerLines: [INITIALIZE, askLine("m1", BYPASS)],
    uuid: (): string => "u-1",
    start: (argv: readonly string[]) => {
      startedArgvs.push(argv);
      return second.child;
    },
  });
  await until(() => hasLineWith(scene.first.stdinLines, '"m1"'), "the program read the mode request");
  if (outcome.says !== undefined) {
    scene.first.say(saidLine(outcome.says));
  }
  scene.first.say(answerLine("m1", outcome.answer));
  await until(() => hasLineWith(scene.toDesktop, '"m1"'), "Desktop was handed the answer");
  scene.callerSays(`${desktopControl(SWITCH, { subtype: "set_model", model: NEON })}\n`);
  await until(() => startedArgvs.length === 1, "the replacement started");
  await until(() => hasLineWith(second.stdinLines, `"${SWITCH}"`), "the replacement read the switch");
  second.say(answerLine(SWITCH, "success"));
  await until(() => hasLineWith(scene.toDesktop, `"${SWITCH}"`), "the switch was accepted");
  await scene.finish(second);
  return modesOn(startedArgvs[0] ?? []);
}

describe("the watch a launcher's model switch builds when it keeps none of its own", () => {
  test("starts no replacement in a bypass the program refused", async () => {
    expect(await modesOfReplacement({ answer: "error" })).not.toContain(BYPASS);
  });

  test("starts the replacement in a bypass the program accepted", async () => {
    expect(await modesOfReplacement({ answer: "success" })).toContain(BYPASS);
  });

  test("starts no replacement in a bypass the program moved off before refusing it", async () => {
    expect(await modesOfReplacement({ answer: "error", says: "default" })).not.toContain(BYPASS);
  });
});
