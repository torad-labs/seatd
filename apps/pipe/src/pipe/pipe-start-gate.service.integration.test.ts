import { expect, test } from "bun:test";
import { mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { until } from "./_pipe-scene.ts";
import {
  answersRead,
  callsOn,
  desktopControl,
  errorAnswer,
  inAskerScene,
  SESSION_SERVER,
  STARTED_TEXT,
  startAnswered,
  startCall,
} from "./_pipe-start-gate-scene.ts";
import {
  ASKER,
  FABLE_LAUNCH,
  kept,
  leftIn,
  NEON,
  NEON_LAUNCH,
  OPUS,
  OPUS_TAGGED,
  PICKER,
  SOL,
  TITLE,
} from "./_pipe-start-scene.ts";

/*
 * What a session's launcher does with its program's `start_session` call before Claude Desktop reads it
 * (32-pipe-seats.md section 2.1), whatever program runs under it: a model the picker does not list is answered
 * here with the list, a listed one reaches Desktop under the picker's id, and what was asked is left for the new
 * session's launcher before Desktop can start it.
 */

/** Each kind of session that asks, by the model Desktop launched it on: native Claude, and the two translators. */
const CALLERS = [
  ["a Claude session", FABLE_LAUNCH],
  ["a Gemini session", NEON_LAUNCH],
  ["a GPT session", SOL],
] as const;
const INVENTED = "gemini-3-pro-high";
const LISTED = PICKER.map((model) => `"${model}"`).join(", ");

for (const [caller, launched] of CALLERS) {
  test(`${caller} that asks for a model the picker does not list is told so with the list, and Desktop never reads the call`, async () => {
    await inAskerScene({ model: launched }, async ({ program, store, seen }) => {
      program.say(startCall("ask-1", { model: INVENTED }));
      await until(() => answersRead(program, "ask-1").length === 1, "the refusal reached the program");

      const [answer] = answersRead(program, "ask-1");
      expect(answer?.isError).toBe(true);
      expect(answer?.text).toBe(`Unknown model "${INVENTED}". Available: ${LISTED}.`);
      expect(callsOn(seen(), SESSION_SERVER)).toEqual([]);
      expect(leftIn(store)).toEqual([]);
    });
  });
}

test("a call refused here is not left open: a later model switch withdraws nothing for it", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, seen }) => {
    program.say(startCall("ask-1", { model: INVENTED }));
    await until(() => answersRead(program, "ask-1").length === 1, "the refusal reached the program");

    host.send(`${desktopControl("switch-1", { subtype: "set_model", model: NEON })}\n`);
    await until(() => host.started.length > 1, "the translator started");
    host.started[1]?.say('{"type":"system","subtype":"init"}');
    await until(() => seen().some((line) => line.includes('"subtype":"init"')), "the translator's output");

    expect(seen().filter((line) => line.includes("ask-1"))).toEqual([]);
  });
});

test("a notice that a session of this family may be starting is left before Desktop reads the call", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async ({ program, store, seen, keptAtStartCall }) => {
    program.say(startCall("ask-1", { model: SOL, effort: "low" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(keptAtStartCall()?.filter((name) => name.startsWith("n."))).toHaveLength(1);
    expect(kept(store, "n")).toMatchObject([
      { asker: ASKER, title: TITLE, model: SOL, effort: "low", askerModel: NEON_LAUNCH, canApply: true },
    ]);
  });
});

test("a start that asks for no model leaves its notice too, so its session knows a call started it", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async ({ program, store, seen }) => {
    program.say(startCall("ask-1"));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(kept(store, "n")).toHaveLength(1);
  });
});

test("a model asked by its bare name reaches Desktop under the id its picker lists", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async ({ program, store, seen }) => {
    program.say(startCall("ask-1", { model: "gem-4-neon" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    const [call] = callsOn(seen(), SESSION_SERVER);
    expect(call).toMatchObject({ requestId: "ask-1", tool: "start_session" });
    expect(call?.args).toMatchObject({ model: NEON, title: TITLE, initiation: "user_asked" });
    expect(kept(store, "n")).toMatchObject([{ model: NEON }]);
  });
});

test("a model asked with a context-window tag reaches Desktop without it, and the new session starts with it", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async (scene) => {
    scene.program.say(startCall("ask-1", { model: OPUS_TAGGED }));
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(callsOn(scene.seen(), SESSION_SERVER)[0]?.args).toMatchObject({ model: OPUS });
    expect(await startAnswered(scene, "ask-1", { model: NEON_LAUNCH })).toContain(`--model=${OPUS_TAGGED}`);
  });
});

test("a model asked by its family word alone resolves to the one listed model of that family", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async ({ program, seen }) => {
    program.say(startCall("ask-1", { model: "opus" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(callsOn(seen(), SESSION_SERVER)[0]?.args).toMatchObject({ model: OPUS });
  });
});

test("a call that names a listed id passes to Desktop as the program wrote it", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, seen }) => {
    const call = startCall("ask-1", { model: NEON });
    program.say(call);
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(seen()).toContain(call);
  });
});

test("the model Desktop last set on the asking session is the one its intent names as its own", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    host.send(`${desktopControl("model-1", { subtype: "set_model", model: OPUS })}\n`);
    await until(() => program.read?.join("").includes("model-1") === true, "the program read the switch");
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(kept(store, "n")).toMatchObject([{ askerModel: OPUS }]);
  });
});

test("a session Desktop moves into bypass permissions mode after its launch may have its starts applied", async () => {
  await inAskerScene({ model: FABLE_LAUNCH, mode: "acceptEdits" }, async ({ program, host, store, seen }) => {
    host.send(`${desktopControl("mode-1", { subtype: "set_permission_mode", mode: "bypassPermissions" })}\n`);
    await until(() => program.read?.join("").includes("mode-1") === true, "the program read the mode");
    program.say(startCall("ask-1", { model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(kept(store, "n")).toMatchObject([{ canApply: true }]);
  });
});

test("a start Desktop refuses leaves nothing behind, and its refusal reaches the program as Desktop wrote it", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: SOL }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const refusal = errorAnswer("ask-1", "start_session is not available on an automated turn.");
    host.send(`${refusal}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the refusal reached the program");

    expect(answersRead(program, "ask-1")[0]?.line).toBe(refusal);
    expect(leftIn(store)).toEqual([]);
  });
});

test("a start that asks for no model and no effort has its answer pass as Desktop wrote it", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async ({ program, host, seen }) => {
    const call = startCall("ask-1");
    program.say(call);
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const answer = mcpReplyLine("ask-1", STARTED_TEXT);
    host.send(`${answer}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(seen()).toContain(call);
    expect(answersRead(program, "ask-1")[0]?.line).toBe(answer);
  });
});

test("a fork takes its caller's model by Desktop's own word: nothing is asked of it, and its answer is unchanged", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: SOL, context: "fork" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const answer = mcpReplyLine("ask-1", STARTED_TEXT);
    host.send(`${answer}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(answersRead(program, "ask-1")[0]?.line).toBe(answer);
    expect(kept(store, "a")).toHaveLength(1);
    expect(kept(store, "a")[0]).not.toHaveProperty("model");
  });
});

test("a session started on another machine has no launcher here: nothing is left, and the answer is unchanged", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: SOL, target: "ssh", host: "devbox" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const answer = mcpReplyLine("ask-1", STARTED_TEXT);
    host.send(`${answer}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(answersRead(program, "ask-1")[0]?.line).toBe(answer);
    expect(leftIn(store)).toEqual([]);
  });
});
