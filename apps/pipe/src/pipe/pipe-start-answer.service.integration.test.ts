import { expect, test } from "bun:test";
import { mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { until } from "./_pipe-scene.ts";
import {
  answerRecording,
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

/** Caller, exact request, model on the first launch, and any change to Desktop's own picker. */
const CALLERS = [
  [FABLE_LAUNCH, NEON, NEON, [NEON]],
  [NEON_LAUNCH, SOL, SOL, [SOL]],
  [SOL, OPUS, OPUS, [OPUS]],
  [NEON_LAUNCH, OPUS_TAGGED, OPUS_TAGGED, [OPUS]],
  [NEON_LAUNCH, "claude-opus-5-5-20261001", OPUS, [OPUS]],
  [OPUS, OPUS_TAGGED, OPUS_TAGGED, []],
] as const;

const SIBLING = "local_9b2e4d10-3c5f-4a77-9e21-6f0d8c1b2a34";

test("launch preserves the call and window, recording a picker id only for a model change", async () => {
  for (const [launched, asked, initial, picker] of CALLERS) {
    const caller = `${launched} requesting ${asked}`;
    await inAskerScene({ model: launched }, async (scene) => {
      const { program, store, seen } = scene;
      const call = startCall("ask-1", { model: asked });
      program.say(call);
      await until(() => callsOn(seen(), SESSION_SERVER).length === 1, `${caller}: Desktop read the call`);
      expect(seen(), caller).toContain(call);
      expect(await startAnswered(scene, "ask-1", { model: launched }), caller).toContain(
        `--model=${initial} `,
      );
      if (picker.length > 0) {
        await answerRecording(scene, 1);
      }
      await until(() => answersRead(program, "ask-1").length === 1, `${caller}: answer reached program`);
      expect(
        callsOn(seen(), MANAGEMENT_SERVER).map(({ tool, args }) => [tool, args]),
        caller,
      ).toEqual(picker.map((model) => ["set_session_model", onChild({ model })]));
      const [answer] = answersRead(program, "ask-1");
      expect(answer?.isError, caller).toBe(false);
      expect(answer?.text, caller).not.toContain("not updated");
      expect(answer?.text.startsWith(STARTED_TEXT), caller).toBe(true);
      expect(answer?.text, caller).toContain(`started on "${asked}" before its first turn, as asked`);
      expect(kept(store, "n"), caller).toEqual([]);
      expect(kept(store, "a"), caller).toEqual([]);
      expect(kept(store, "c"), caller).toEqual([]);
    });
  }
});

test("Desktop records only changed settings; the caller hears the effort actually used", async () => {
  const model = ["set_session_model", onChild({ model: CARBON })];
  const lowered = ["set_session_effort", onChild({ effort: CARBON_MAX_EFFORT })];
  const capped = [`started on "${CARBON}"`, `at ${CARBON_MAX_EFFORT} effort, not max`];
  const request = { model: CARBON, effort: "max" };
  for (const [effort, ask, runsAt, expected, notes] of [
    ["xhigh", request, CARBON_MAX_EFFORT, [model, lowered], capped],
    [CARBON_MAX_EFFORT, request, CARBON_MAX_EFFORT, [model], capped],
    [
      "high",
      { effort: "low" },
      "low",
      [["set_session_effort", onChild({ effort: "low" })]],
      ["started on low effort before its first turn"],
    ],
  ] as const) {
    const launch = { model: FABLE_LAUNCH, effort };
    await inAskerScene(launch, async (scene) => {
      const { program, seen } = scene;
      const call = startCall("ask-1", ask);
      program.say(call);
      await until(() => callsOn(seen(), SESSION_SERVER).length === 1, `Desktop read the call at ${effort}`);
      expect(seen()).toContain(call);
      const launched = await startAnswered(scene, "ask-1", launch);
      await answerRecording(scene, expected.length);
      await until(() => answersRead(program, "ask-1").length === 1, `answer reached program at ${effort}`);
      expect(launched, effort).toContain(`--effort=${runsAt}`);
      expect(
        callsOn(seen(), MANAGEMENT_SERVER).map(({ tool, args }) => [tool, args]),
        effort,
      ).toEqual(expected.map((entry) => [...entry]));
      const [answer] = answersRead(program, "ask-1");
      for (const note of notes) {
        expect(answer?.text, effort).toContain(note);
      }
    });
  }
});

test("a session that starts after its caller was told it was unconfirmed still starts on the model, and is recorded then", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");
    const [answer] = answersRead(program, "ask-1");
    expect(answer?.text.startsWith(STARTED_TEXT)).toBe(true);
    expect(answer?.text).toContain(`not confirmed on "${NEON}"`);
    expect(callsOn(seen(), MANAGEMENT_SERVER)).toEqual([]);
    expect(kept(store, "a")).toHaveLength(1);
    // A launch of the same title, but not the addressed child, cannot steal the delayed start.
    const other = await launchChild(store, FABLE_LAUNCH, { child: SIBLING });
    expect(other.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
    expect(kept(store, "a")).toHaveLength(1);
    const launched = await launchChild(store, FABLE_LAUNCH);
    const [recorded] = await answerRecording(scene, 1);

    expect(launched.join(" ")).toContain(`--model=${NEON}`);
    expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: NEON }) });
    expect(answersRead(program, "ask-1")).toHaveLength(1);
  });
});
test("outside bypass a different model or window stays as launched and the answer explains why", async () => {
  for (const [model, asked] of [
    [FABLE_LAUNCH, NEON],
    [OPUS, OPUS_TAGGED],
  ] as const) {
    await inAskerScene({ model, mode: "acceptEdits" }, async (scene) => {
      const { program, seen } = scene;
      program.say(startCall("ask-1", { model: asked }));
      await until(() => callsOn(seen(), SESSION_SERVER).length === 1, `Desktop read ${asked}`);
      const launched = await startAnswered(scene, "ask-1", { model });
      await until(() => answersRead(program, "ask-1").length === 1, `answer about ${asked}`);
      const [answer] = answersRead(program, "ask-1");
      expect(launched, asked).toContain(`--model=${model} `);
      expect(answer?.text, asked).toContain(`not "${asked}"`);
      expect(answer?.text, asked).toContain("not in bypass permissions mode");
      expect(answer?.text, asked).not.toContain("as asked");
      expect(callsOn(seen(), MANAGEMENT_SERVER), asked).toEqual([]);
    });
  }
});

test("when Desktop will not record the model, the program is told the session runs on it and the record may differ", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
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
    expect(kept(store, "c")).toEqual([]);
  });
});
