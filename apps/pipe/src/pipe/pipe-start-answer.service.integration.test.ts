import { expect, test } from "bun:test";
import { mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { until } from "./_pipe-scene.ts";
import {
  answerRecording,
  answersRead,
  callsOn,
  errorAnswer,
  inAskerScene,
  launchChild,
  MANAGEMENT_SERVER,
  onChild,
  SESSION_SERVER,
  STARTED_TEXT,
  startCall,
} from "./_pipe-start-gate-scene.ts";
import {
  CARBON,
  CARBON_MAX_EFFORT,
  FABLE_LAUNCH,
  NEON,
  NEON_LAUNCH,
  OPUS,
  OPUS_TAGGED,
  SOL,
} from "./_pipe-start-scene.ts";

/*
 * What a session's launcher does with Claude Desktop's answer to its program's `start_session` call
 * (32-pipe-seats.md section 2.1): it waits a short while for the new session's launcher to say what it started on,
 * has Desktop record that, and tells the program plainly what the session runs on, or why it is not what was asked.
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
      const { program, host, store, seen } = scene;
      program.say(startCall("ask-1", { model: asked }));
      await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
      expect(launchChild(store, launched)).toContain(`--model=${asked}`);
      host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
      const [recorded] = await answerRecording(scene, 1);
      await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

      expect(recorded).toMatchObject({
        tool: "set_session_model",
        args: onChild({ model: asked }),
      });
      const [answer] = answersRead(program, "ask-1");
      expect(answer?.isError).toBe(false);
      expect(answer?.text.startsWith(STARTED_TEXT)).toBe(true);
      expect(answer?.text).toContain(`started on "${asked}" before its first turn, as asked`);
      expect(store.names()).toEqual([]);
    });
  });
}

test("an effort asked beside the model is recorded with it, lowered to the most Desktop allows, and the program is told", async () => {
  await inAskerScene({ model: FABLE_LAUNCH, effort: "xhigh" }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: CARBON, effort: "max" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    expect(launchChild(store, FABLE_LAUNCH, "xhigh")).toContain(`--effort=${CARBON_MAX_EFFORT}`);
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    const recorded = await answerRecording(scene, MODEL_AND_EFFORT);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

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
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: CARBON, effort: "max" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    launchChild(store, FABLE_LAUNCH);
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    const recorded = await answerRecording(scene, 1);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(recorded.map((call) => call.tool)).toEqual(["set_session_model"]);
    expect(answersRead(program, "ask-1")[0]?.text).toContain(`at ${CARBON_MAX_EFFORT} effort, not max`);
  });
});

test("an effort asked with no model is put in place and recorded, and the program is told", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { effort: "low" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    expect(launchChild(store, FABLE_LAUNCH)).toContain("--effort=low");
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    const recorded = await answerRecording(scene, 1);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(recorded.map((call) => [call.tool, call.args])).toEqual([
      ["set_session_effort", onChild({ effort: "low" })],
    ]);
    expect(answersRead(program, "ask-1")[0]?.text).toContain("started on low effort before its first turn");
  });
});

test("Desktop is asked to record a tagged model under the id its picker lists", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: OPUS_TAGGED }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    launchChild(store, NEON_LAUNCH);
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    const [recorded] = await answerRecording(scene, 1);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(recorded?.args).toEqual(onChild({ model: OPUS }));
    expect(answersRead(program, "ask-1")[0]?.text).toContain(`started on "${OPUS_TAGGED}"`);
  });
});

test("a session that starts only after Desktop answered is still waited for, and the program is told once", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    launchChild(store, FABLE_LAUNCH);
    await answerRecording(scene, 1);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(answersRead(program, "ask-1")[0]?.text).toContain("as asked");
  });
});

test("a session whose launcher never says what it started on is not called confirmed", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, seen }) => {
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    const [answer] = answersRead(program, "ask-1");
    expect(answer?.text.startsWith(STARTED_TEXT)).toBe(true);
    expect(answer?.text).toContain(`not confirmed on "${NEON}"`);
    expect(callsOn(seen(), MANAGEMENT_SERVER)).toEqual([]);
  });
});

test("a session that starts after its caller was told it was unconfirmed is recorded then", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");
    expect(launchChild(store, FABLE_LAUNCH)).toContain(`--model=${NEON}`);
    const [recorded] = await answerRecording(scene, 1);

    expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: NEON }) });
    expect(answersRead(program, "ask-1")).toHaveLength(1);
  });
});

test("a caller outside bypass permissions mode is told the session was left on Desktop's choice, and why", async () => {
  await inAskerScene({ model: FABLE_LAUNCH, mode: "acceptEdits" }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    expect(launchChild(store, FABLE_LAUNCH)).toContain(`--model=${FABLE_LAUNCH}`);
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    const [answer] = answersRead(program, "ask-1");
    expect(answer?.text).toContain(`not "${NEON}"`);
    expect(answer?.text).toContain("not in bypass permissions mode");
    expect(callsOn(seen(), MANAGEMENT_SERVER)).toEqual([]);
  });
});

test("when Desktop will not record the model, the program is told the session runs on it and the record may differ", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    launchChild(store, FABLE_LAUNCH);
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    await until(() => callsOn(seen(), MANAGEMENT_SERVER).length === 1, "Desktop asked to record the model");
    const [call] = callsOn(seen(), MANAGEMENT_SERVER);
    host.send(`${errorAnswer(call?.requestId ?? "", "The user declined.")}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    const [answer] = answersRead(program, "ask-1");
    expect(answer?.text).toContain(`started on "${NEON}"`);
    expect(answer?.text).toContain("record of it was not updated (The user declined.)");
  });
});
