import { expect, test } from "bun:test";
import { mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { until } from "./_pipe-scene.ts";
import {
  answerRecording,
  desktopControl,
  errorAnswer,
  inAskerScene,
  launchChild,
  MANAGEMENT_SERVER,
  onChild,
  SESSION_SERVER,
  STARTED_TEXT,
  startAnswered,
  startCall,
} from "./_pipe-start-gate-scene.ts";
import {
  CARBON,
  CARBON_MAX_EFFORT,
  FABLE_LAUNCH,
  kept,
  NEON,
  NEON_LAUNCH,
  OPUS,
  OPUS_TAGGED,
  SOL,
} from "./_pipe-start-scene.ts";
import { answersRead, callsOn } from "./_pipe-start-seen.ts";

/*
 * What a session's launcher does with Claude Desktop's answer to its program's `start_session` call
 * (32-pipe-seats.md section 2.1): it addresses what was asked to the session the answer names, waits a short while
 * for that session's launcher to say what it started on, has Desktop record that, and tells the program plainly
 * what the session runs on, or why it is not what was asked.
 */

/** Each kind of session that asks, by the model Desktop launched it on, and a model of another provider it asks for. */
const CALLERS = [
  ["a Claude session", FABLE_LAUNCH, NEON],
  ["a Gemini session", NEON_LAUNCH, SOL],
  ["a GPT session", SOL, OPUS],
] as const;
const MODEL_AND_EFFORT = 2;

for (const [caller, launched, asked] of CALLERS) {
  test(`${caller} that asks for another provider's model is told the new session started on it, and Desktop records it`, async () => {
    await inAskerScene({ model: launched }, async (scene) => {
      const { program, store, seen } = scene;
      program.say(startCall("ask-1", { model: asked }));
      await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
      expect(await startAnswered(scene, "ask-1", { model: launched })).toContain(`--model=${asked}`);
      const [recorded] = await answerRecording(scene, 1);
      await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

      expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: asked }) });
      const [answer] = answersRead(program, "ask-1");
      expect(answer?.isError).toBe(false);
      expect(answer?.text.startsWith(STARTED_TEXT)).toBe(true);
      expect(answer?.text).toContain(`started on "${asked}" before its first turn, as asked`);
      expect(kept(store, "n")).toEqual([]);
      expect(kept(store, "a")).toEqual([]);
      expect(kept(store, "c")).toEqual([]);
    });
  });
}

test("an effort asked beside the model is recorded with it, lowered to the most Desktop allows, and the program is told", async () => {
  await inAskerScene({ model: FABLE_LAUNCH, effort: "xhigh" }, async (scene) => {
    const { program, seen } = scene;
    program.say(startCall("ask-1", { model: CARBON, effort: "max" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const launched = await startAnswered(scene, "ask-1", { model: FABLE_LAUNCH, effort: "xhigh" });
    const recorded = await answerRecording(scene, MODEL_AND_EFFORT);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(launched).toContain(`--effort=${CARBON_MAX_EFFORT}`);
    expect(recorded.map((call) => [call.tool, call.args])).toEqual([
      ["set_session_model", onChild({ model: CARBON })],
      ["set_session_effort", onChild({ effort: CARBON_MAX_EFFORT })],
    ]);
    const [answer] = answersRead(program, "ask-1");
    expect(answer?.text).toContain(`started on "${CARBON}"`);
    expect(answer?.text).toContain(`at ${CARBON_MAX_EFFORT} effort, not max`);
  });
});

test("an effort Desktop already launched the session at is not called the higher one that was asked", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, seen } = scene;
    program.say(startCall("ask-1", { model: CARBON, effort: "max" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    await startAnswered(scene, "ask-1", { model: FABLE_LAUNCH });
    const recorded = await answerRecording(scene, 1);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(recorded.map((call) => call.tool)).toEqual(["set_session_model"]);
    expect(answersRead(program, "ask-1")[0]?.text).toContain(`at ${CARBON_MAX_EFFORT} effort, not max`);
  });
});

test("an effort asked with no model is put in place and recorded, and the program is told", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, seen } = scene;
    program.say(startCall("ask-1", { effort: "low" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const launched = await startAnswered(scene, "ask-1", { model: FABLE_LAUNCH });
    const recorded = await answerRecording(scene, 1);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(launched).toContain("--effort=low");
    expect(recorded.map((call) => [call.tool, call.args])).toEqual([
      ["set_session_effort", onChild({ effort: "low" })],
    ]);
    expect(answersRead(program, "ask-1")[0]?.text).toContain("started on low effort before its first turn");
  });
});

test("the effort Desktop last set on the asking session is the one its starts are matched against", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    const flags = { subtype: "apply_flag_settings", settings: { effortLevel: "max" } };
    host.send(`${desktopControl("effort-1", flags)}\n`);
    await until(() => program.read?.join("").includes("effort-1") === true, "the program read the effort");
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(kept(store, "n")).toMatchObject([{ askerEffort: "max" }]);
  });
});

test("Desktop is asked to record a tagged model under the id its picker lists", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async (scene) => {
    const { program, seen } = scene;
    program.say(startCall("ask-1", { model: OPUS_TAGGED }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    await startAnswered(scene, "ask-1", { model: NEON_LAUNCH });
    const [recorded] = await answerRecording(scene, 1);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(recorded?.args).toEqual(onChild({ model: OPUS }));
    expect(answersRead(program, "ask-1")[0]?.text).toContain(`started on "${OPUS_TAGGED}"`);
  });
});

test("a window asked for on the model Desktop already launched stays on the session: Desktop is not asked to record a model it already records", async () => {
  await inAskerScene({ model: OPUS }, async (scene) => {
    const { program, seen } = scene;
    program.say(startCall("ask-1", { model: OPUS_TAGGED }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const launched = await startAnswered(scene, "ask-1", { model: OPUS });
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(launched).toContain(`--model=${OPUS_TAGGED}`);
    expect(callsOn(seen(), MANAGEMENT_SERVER)).toEqual([]);
    expect(answersRead(program, "ask-1")[0]?.text).toContain(
      `started on "${OPUS_TAGGED}" before its first turn, as asked`,
    );
  });
});

test("a session whose launcher has not said what it started on is not called confirmed", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    const [answer] = answersRead(program, "ask-1");
    expect(answer?.text.startsWith(STARTED_TEXT)).toBe(true);
    expect(answer?.text).toContain(`not confirmed on "${NEON}"`);
    expect(callsOn(seen(), MANAGEMENT_SERVER)).toEqual([]);
    expect(kept(store, "a")).toHaveLength(1);
  });
});

test("a session that starts after its caller was told it was unconfirmed still starts on the model, and is recorded then", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");
    const launched = await launchChild(store, FABLE_LAUNCH);
    const [recorded] = await answerRecording(scene, 1);

    expect(launched.join(" ")).toContain(`--model=${NEON}`);
    expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: NEON }) });
    expect(answersRead(program, "ask-1")).toHaveLength(1);
  });
});

test("a caller outside bypass permissions mode is told the session was left on Desktop's choice, and why", async () => {
  await inAskerScene({ model: FABLE_LAUNCH, mode: "acceptEdits" }, async (scene) => {
    const { program, seen } = scene;
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const launched = await startAnswered(scene, "ask-1", { model: FABLE_LAUNCH });
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    const [answer] = answersRead(program, "ask-1");
    expect(launched).toContain(`--model=${FABLE_LAUNCH}`);
    expect(answer?.text).toContain(`not "${NEON}"`);
    expect(answer?.text).toContain("not in bypass permissions mode");
    expect(callsOn(seen(), MANAGEMENT_SERVER)).toEqual([]);
  });
});

test("a caller outside bypass permissions mode asking for a context window Desktop omits is told it was left on Desktop's choice", async () => {
  await inAskerScene({ model: OPUS, mode: "acceptEdits" }, async (scene) => {
    const { program, seen } = scene;
    program.say(startCall("ask-1", { model: OPUS_TAGGED }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const launched = await startAnswered(scene, "ask-1", { model: OPUS });
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    const [answer] = answersRead(program, "ask-1");
    expect(launched).toContain(`--model=${OPUS} `);
    expect(answer?.text).toContain(`not "${OPUS_TAGGED}"`);
    expect(answer?.text).toContain("not in bypass permissions mode");
    expect(answer?.text).not.toContain("as asked");
    expect(callsOn(seen(), MANAGEMENT_SERVER)).toEqual([]);
  });
});

test("when Desktop will not record the model, the program is told the session runs on it and the record may differ", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, seen } = scene;
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    await startAnswered(scene, "ask-1", { model: FABLE_LAUNCH });
    await until(() => callsOn(seen(), MANAGEMENT_SERVER).length === 1, "Desktop asked to record the model");
    const [call] = callsOn(seen(), MANAGEMENT_SERVER);
    host.send(`${errorAnswer(call?.requestId ?? "", "The user declined.")}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    const [answer] = answersRead(program, "ask-1");
    expect(answer?.text).toContain(`started on "${NEON}"`);
    expect(answer?.text).toContain("record of it was not updated (The user declined.)");
  });
});
