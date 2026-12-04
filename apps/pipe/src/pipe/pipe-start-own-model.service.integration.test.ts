import { expect, test } from "bun:test";
import { mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { until } from "./_pipe-scene.ts";
import {
  answerRecording,
  inAskerScene,
  launchChild,
  MANAGEMENT_SERVER,
  onChild,
  SESSION_SERVER,
  startAnswered,
  startCall,
} from "./_pipe-start-gate-scene.ts";
import { CARD, leftIn, OPUS, OPUS_TAGGED, PICKER, TITLE } from "./_pipe-start-scene.ts";
import { answersRead, callsOn } from "./_pipe-start-seen.ts";

/*
 * A caller that asks for its own model in another letter case (32-pipe-seats.md section 2.1). Desktop drops a name it
 * does not know and starts the child on the caller's model, which here is the model asked, so the call is not
 * refused and its caller is told the child is on that model. Every other name in another case stays refused.
 */

const INVENTED = "gemini-3-pro-high";
const LISTED = PICKER.map((model) => `"${model}"`).join(", ");

const OWN_MODEL_IN_OTHER_CASE = "Claude-Opus-5-5";

for (const [caller, launched] of [
  ["a caller on its model plain", OPUS],
  ["a caller on its model with the 1M window", OPUS_TAGGED],
] as const) {
  test(`${caller} that asks for its own model in another case is not refused: the call reaches Desktop as written, and the answer says the child is on that model`, async () => {
    await inAskerScene({ model: launched }, async (scene) => {
      const call = startCall("ask-1", { model: OWN_MODEL_IN_OTHER_CASE });
      scene.program.say(call);
      await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

      expect(scene.seen()).toContain(call);
      // Desktop drops the name and starts the child on its caller's model, window and all: nothing is changed.
      expect(await startAnswered(scene, "ask-1", { model: launched })).toContain(`--model=${launched} `);
      await until(() => answersRead(scene.program, "ask-1").length === 1, "the answer reached the program");

      const [answer] = answersRead(scene.program, "ask-1");
      expect(answer?.isError).toBe(false);
      expect(answer?.text).toContain(`started on "${OPUS}" before its first turn, as asked`);
      expect(callsOn(scene.seen(), "ccd_session_mgmt")).toEqual([]);
    });
  });
}

test("a caller on its model plain that asks for it in another case with a window gets the window on the child", async () => {
  await inAskerScene({ model: OPUS }, async (scene) => {
    scene.program.say(startCall("ask-1", { model: `${OWN_MODEL_IN_OTHER_CASE}[1m]` }));
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(await startAnswered(scene, "ask-1", { model: OPUS })).toContain(`--model=${OPUS_TAGGED} `);
  });
});

test("an uppercase window tag on the caller's own model stays lowercase and never rewrites a matching launch", async () => {
  await inAskerScene({ model: OPUS_TAGGED }, async (scene) => {
    scene.program.say(startCall("ask-1", { model: "CLAUDE-OPUS-5-5[1M]" }));
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(await startAnswered(scene, "ask-1", { model: OPUS_TAGGED })).toContain(`--model=${OPUS_TAGGED} `);
  });
});

test("when Desktop launches the child with the caller's wrong-case spelling verbatim, the child normalizes it and updates Desktop's record", async () => {
  await inAskerScene({ model: OPUS }, async (scene) => {
    scene.program.say(startCall("ask-1", { model: OWN_MODEL_IN_OTHER_CASE }));
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(await startAnswered(scene, "ask-1", { model: OWN_MODEL_IN_OTHER_CASE })).toContain(
      `--model=${OPUS} `,
    );
    const [recorded] = await answerRecording(scene, 1);
    await until(() => answersRead(scene.program, "ask-1").length === 1, "the answer reached the program");

    expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: OPUS }) });
    expect(answersRead(scene.program, "ask-1")[0]?.text).toContain(
      `started on "${OPUS}" before its first turn, as asked`,
    );
  });
});

test("outside bypass mode, a child Desktop launched with a wrong-case spelling is reported as left on Desktop's choice, not as asked", async () => {
  await inAskerScene({ model: OPUS, mode: "acceptEdits" }, async (scene) => {
    scene.program.say(startCall("ask-1", { model: OWN_MODEL_IN_OTHER_CASE }));
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(await startAnswered(scene, "ask-1", { model: OWN_MODEL_IN_OTHER_CASE })).toContain(
      `--model=${OWN_MODEL_IN_OTHER_CASE} `,
    );
    await until(() => answersRead(scene.program, "ask-1").length === 1, "the answer reached the program");

    const [answer] = answersRead(scene.program, "ask-1");
    expect(answer?.text).toContain("not in bypass permissions mode");
    expect(answer?.text).toContain(`"${OWN_MODEL_IN_OTHER_CASE}"`);
    expect(answer?.text).not.toContain("as asked");
    expect(callsOn(scene.seen(), MANAGEMENT_SERVER)).toEqual([]);
  });
});

test("outside bypass mode, a window asked for on the caller's own model is reported as not applied when Desktop omits it", async () => {
  await inAskerScene({ model: OPUS, mode: "acceptEdits" }, async (scene) => {
    scene.program.say(startCall("ask-1", { model: `${OWN_MODEL_IN_OTHER_CASE}[1m]` }));
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(await startAnswered(scene, "ask-1", { model: OPUS })).toContain(`--model=${OPUS} `);
    await until(() => answersRead(scene.program, "ask-1").length === 1, "the answer reached the program");

    const [answer] = answersRead(scene.program, "ask-1");
    expect(answer?.text).toContain("not in bypass permissions mode");
    expect(answer?.text).toContain(`not "${OPUS_TAGGED}"`);
    expect(answer?.text).not.toContain("as asked");
  });
});

test("a card proposing the caller's own model in another case normalizes a verbatim launch and updates Desktop's record", async () => {
  await inAskerScene({ model: OPUS }, async (scene) => {
    scene.program.say(startCall("ask-1", { model: OWN_MODEL_IN_OTHER_CASE, initiation: "own_initiative" }));
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the proposal");
    scene.host.send(`${mcpReplyLine("ask-1", `Proposed "${TITLE}" (task_id: ${CARD}).`)}\n`);
    await until(() => answersRead(scene.program, "ask-1").length === 1, "card answer reached the program");

    const launched = await launchChild(scene.store, OWN_MODEL_IN_OTHER_CASE);
    const [recorded] = await answerRecording(scene, 1);

    expect(launched.join(" ")).toContain(`--model=${OPUS}`);
    expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: OPUS }) });
  });
});

test("an offer naming the caller's own model in another case is not refused and reaches Desktop as written", async () => {
  await inAskerScene({ model: OPUS }, async (scene) => {
    const call = startCall("ask-1", {
      model: OWN_MODEL_IN_OTHER_CASE,
      initiation: "offer",
      prompt: undefined,
    });
    scene.program.say(call);
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the offer");

    expect(scene.seen()).toContain(call);
  });
});

test("a caller on an unlisted model asking for it in another case with an effort is refused with the picker list", async () => {
  await inAskerScene({ model: "claude-custom-unlisted" }, async ({ program, seen, store }) => {
    program.say(startCall("ask-1", { model: "Claude-Custom-Unlisted", effort: "low" }));
    await until(() => answersRead(program, "ask-1").length === 1, "refusal reached the program");

    const [answer] = answersRead(program, "ask-1");
    expect(answer?.isError).toBe(true);
    expect(answer?.text).toBe(`Unknown model "Claude-Custom-Unlisted". Available: ${LISTED}.`);
    expect(callsOn(seen(), SESSION_SERVER)).toEqual([]);
    expect(leftIn(store)).toEqual([]);
  });
});

test("the caller's own model in another case with a date suffix is accepted and normalized on launch", async () => {
  await inAskerScene({ model: OPUS }, async (scene) => {
    scene.program.say(startCall("ask-1", { model: "Claude-Opus-5-5-20261001" }));
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(await startAnswered(scene, "ask-1", { model: "Claude-Opus-5-5-20261001" })).toContain(
      `--model=${OPUS} `,
    );
    const [recorded] = await answerRecording(scene, 1);
    await until(() => answersRead(scene.program, "ask-1").length === 1, "answer reached the program");

    expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: OPUS }) });
    expect(answersRead(scene.program, "ask-1")[0]?.text).toContain(
      `started on "${OPUS}" before its first turn, as asked`,
    );
  });
});

/** Each name that is still no model Desktop would start the child on, for a caller on `claude-opus-5-5`. */
const STILL_REFUSED_FOR_OPUS = [
  "Claude-Sonnet-5-5",
  "CLAUDE-FABLE-5-2",
  "opus",
  "Opus",
  "gem-4-neon",
  "claude-opus-5-4",
  INVENTED,
] as const;

test("a caller on claude-opus-5-5 that asks for another model in another case, a short name or an unlisted name is still refused with the list", async () => {
  await inAskerScene({ model: OPUS_TAGGED }, async ({ program, seen, store }) => {
    for (const [index, model] of STILL_REFUSED_FOR_OPUS.entries()) {
      program.say(startCall(`ask-${index}`, { model }));
    }
    await until(
      () => STILL_REFUSED_FOR_OPUS.every((_, index) => answersRead(program, `ask-${index}`).length === 1),
      "the refusals reached the program",
    );

    for (const [index, model] of STILL_REFUSED_FOR_OPUS.entries()) {
      const [answer] = answersRead(program, `ask-${index}`);
      expect(answer?.isError).toBe(true);
      expect(answer?.text).toBe(`Unknown model "${model}". Available: ${LISTED}.`);
    }
    expect(callsOn(seen(), SESSION_SERVER)).toEqual([]);
    expect(leftIn(store)).toEqual([]);
  });
});
