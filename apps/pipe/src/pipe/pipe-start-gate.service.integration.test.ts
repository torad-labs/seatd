import { expect, test } from "bun:test";
import { mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { until } from "./_pipe-scene.ts";
import {
  desktopControl,
  errorAnswer,
  inAskerScene,
  launchChild,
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
import { answersRead, callsOn } from "./_pipe-start-seen.ts";
import { acceptSwitch } from "./_pipe-switch-scene.ts";

/*
 * What a session's launcher does with its program's `start_session` call before Claude Desktop reads it
 * (32-pipe-seats.md section 2.1), whatever program runs under it: a model the picker does not list is answered
 * here with the list, a listed one reaches Desktop exactly as the program wrote it, and a notice is left for the new
 * session's launcher before Desktop can start it.
 */

/** Each kind of session that asks, by the model Desktop launched it on: native Claude, and the two translators. */
const CALLERS = [
  ["a Claude session", FABLE_LAUNCH],
  ["a Gemini session", NEON_LAUNCH],
  ["a GPT session", SOL],
] as const;
/**
 * Names Desktop starts on the caller's own model with nothing said: an invented id, a short name, a family word,
 * a listed id in another case, an unlisted model, and a form Desktop used to register.
 */
const INVENTED = "gemini-3-pro-high";
const UNLISTED = [
  INVENTED,
  "gem-4-neon",
  "opus",
  "Claude-Opus-5-5",
  "claude-haiku-4-5",
  "claude--claude-opus-5-5",
] as const;
const DATED_OPUS = "claude-opus-5-5-20261001";
/** Longer than the 512 KiB a line was once read whole up to. */
const LONG_PROMPT_BYTES = 600_000;
const LISTED = PICKER.map((model) => `"${model}"`).join(", ");

for (const [caller, launched] of CALLERS) {
  test(`${caller} that asks for a model the picker does not list is told so with the list, and Desktop never reads the call`, async () => {
    await inAskerScene({ model: launched }, async ({ program, store, seen }) => {
      for (const [index, model] of UNLISTED.entries()) {
        program.say(startCall(`ask-${index}`, { model }));
      }
      await until(
        () => UNLISTED.every((_, index) => answersRead(program, `ask-${index}`).length === 1),
        "the refusals reached the program",
      );

      for (const [index, model] of UNLISTED.entries()) {
        const [answer] = answersRead(program, `ask-${index}`);
        expect(answer?.isError).toBe(true);
        expect(answer?.text).toBe(`Unknown model "${model}". Available: ${LISTED}.`);
      }
      expect(callsOn(seen(), SESSION_SERVER)).toEqual([]);
      expect(leftIn(store)).toEqual([]);
    });
  });
}

test("a caller asking for its own model in another letter case is also refused with the list", async () => {
  for (const launched of [OPUS, OPUS_TAGGED] as const) {
    await inAskerScene({ model: launched }, async ({ program, store, seen }) => {
      program.say(startCall("ask-1", { model: "Claude-Opus-5-5" }));
      await until(() => answersRead(program, "ask-1").length === 1, "refusal reached the program");

      const [answer] = answersRead(program, "ask-1");
      expect(answer?.isError).toBe(true);
      expect(answer?.text).toBe(`Unknown model "Claude-Opus-5-5". Available: ${LISTED}.`);
      expect(callsOn(seen(), SESSION_SERVER)).toEqual([]);
      expect(leftIn(store)).toEqual([]);
    });
  }
});

test("a listed id asked with a date after it is not refused: the call reaches Desktop as written, and the session starts on the listed id", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async (scene) => {
    const call = startCall("ask-1", { model: DATED_OPUS });
    scene.program.say(call);
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(scene.seen()).toContain(call);
    expect(await startAnswered(scene, "ask-1", { model: NEON_LAUNCH })).toContain(`--model=${OPUS} `);
  });
});

test("a start call far longer than a line is held for is still read: an unlisted model in it is refused with the list", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, seen }) => {
    program.say(startCall("ask-1", { model: INVENTED, prompt: "x".repeat(LONG_PROMPT_BYTES) }));
    await until(() => answersRead(program, "ask-1").length === 1, "the refusal reached the program");

    expect(answersRead(program, "ask-1")[0]?.text).toBe(`Unknown model "${INVENTED}". Available: ${LISTED}.`);
    expect(callsOn(seen(), SESSION_SERVER)).toEqual([]);
  });
});

test("a call refused here is not left open: a later model switch withdraws nothing for it", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, seen }) => {
    program.say(startCall("ask-1", { model: INVENTED }));
    await until(() => answersRead(program, "ask-1").length === 1, "the refusal reached the program");

    host.send(`${desktopControl("switch-1", { subtype: "set_model", model: NEON })}\n`);
    await until(() => host.started.length > 1, "the translator started");
    host.started[1]?.say('{"type":"system","subtype":"init"}');
    await until(() => seen().some((line) => line.includes('"subtype":"init"')), "the translator's output");

    await acceptSwitch(host.started[1], "switch-1");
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

test("a start that asks for no model and no effort leaves nothing, so no launch waits for it", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1"));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const waited: number[] = [];
    await launchChild(store, NEON_LAUNCH, { waited });
    host.send(`${mcpReplyLine("ask-1", STARTED_TEXT)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(waited).toEqual([]);
    expect(leftIn(store)).toEqual([]);
  });
});

test("a model asked with a context-window tag reaches Desktop as the program wrote it, and the new session starts with it", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async (scene) => {
    const call = startCall("ask-1", { model: OPUS_TAGGED });
    scene.program.say(call);
    await until(() => callsOn(scene.seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(scene.seen()).toContain(call);
    expect(await startAnswered(scene, "ask-1", { model: NEON_LAUNCH })).toContain(`--model=${OPUS_TAGGED}`);
  });
});

test("the launcher writes Desktop nothing of its own for a start: only the program's own call is read", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async ({ program, store, seen }) => {
    program.say(startCall("ask-1", { model: SOL }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");

    expect(callsOn(seen(), SESSION_SERVER)[0]?.args).toMatchObject({ model: SOL, title: TITLE });
    expect(kept(store, "n")).toMatchObject([{ model: SOL }]);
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
    expect(leftIn(store)).toEqual([]);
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
