import { expect, test } from "bun:test";
import { mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { answerLine, toldOf, untilRead } from "./_pipe-mode-scene.ts";
import { until } from "./_pipe-scene.ts";
import {
  desktopControl,
  errorAnswer,
  inAskerScene,
  launchChild,
  SESSION_SERVER,
  STARTED_TEXT,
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
 * here with the list, a listed one reaches Desktop exactly as the program wrote it, or as the listed id when only its
 * letter case differs, and a notice is left for the new session's launcher before Desktop can start it.
 */

/**
 * Names Desktop starts on the caller's own model with nothing said: an invented id, a short name, a family word,
 * an unlisted model, and a form Desktop used to register.
 */
const INVENTED = "gemini-3-pro-high";
const UNLISTED = [
  INVENTED,
  "gem-4-neon",
  "opus",
  "claude-haiku-4-5",
  "claude--claude-opus-5-5",
] as const;
const CALLERS = [
  [FABLE_LAUNCH, UNLISTED],
  [NEON_LAUNCH, UNLISTED],
  [SOL, UNLISTED],
] as const;
/** Longer than the 512 KiB a line was once read whole up to. */
const LONG_PROMPT_BYTES = 600_000;
const LISTED = PICKER.map((model) => `"${model}"`).join(", ");
test("unlisted models are refused locally with the picker list on both native and translated starts", async () => {
  for (const [caller, names] of CALLERS) {
    await inAskerScene({ model: caller }, async ({ program, store, seen }) => {
      for (const [index, model] of names.entries()) {
        program.say(startCall(`ask-${index}`, { model }));
      }
      await until(
        () => names.every((_, index) => answersRead(program, `ask-${index}`).length === 1),
        `${caller}: refusals reached the program`,
      );

      for (const [index, model] of names.entries()) {
        const [answer] = answersRead(program, `ask-${index}`);
        expect(answer?.isError, `${caller}: ${model}`).toBe(true);
        expect(answer?.text, `${caller}: ${model}`).toBe(`Unknown model "${model}". Available: ${LISTED}.`);
      }
      expect(callsOn(seen(), SESSION_SERVER), caller).toEqual([]);
      expect(leftIn(store), caller).toEqual([]);
    });
  }
});

test("a listed id in another letter case reaches Desktop as the listed id, whoever may apply it", async () => {
  for (const mode of ["bypassPermissions", "default"]) {
    for (const [asked, given] of [
      ["Claude-Opus-5-5", OPUS],
      ["CLAUDE-OPUS-5-5[1M]", OPUS_TAGGED],
    ] as const) {
      await inAskerScene({ model: NEON_LAUNCH, mode }, async ({ program, host, store, seen }) => {
        const label = `${asked} in ${mode}`;
        program.say(startCall("ask-1", { model: asked, effort: "low" }));
        await until(() => callsOn(seen(), SESSION_SERVER).length === 1, `${label}: Desktop read the call`);
        expect(callsOn(seen(), SESSION_SERVER)[0], label).toMatchObject({
          requestId: "ask-1",
          args: { model: given, effort: "low", title: TITLE },
        });
        expect(kept(store, "n"), label).toMatchObject([{ model: given, effort: "low" }]);
        const answer = errorAnswer("ask-1", "not started");
        host.send(`${answer}\n`);
        await until(() => answersRead(program, "ask-1").length === 1, `${label}: answered`);
        expect(answersRead(program, "ask-1")[0]?.line, label).toBe(answer);
      });
    }
  }
});

test("an oversized unlisted start is refused locally and leaves nothing to withdraw on a switch", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, seen }) => {
    program.say(startCall("ask-1", { model: INVENTED, prompt: "x".repeat(LONG_PROMPT_BYTES) }));
    await until(() => answersRead(program, "ask-1").length === 1, "the refusal reached the program");

    expect(answersRead(program, "ask-1")[0]?.text).toBe(`Unknown model "${INVENTED}". Available: ${LISTED}.`);
    expect(callsOn(seen(), SESSION_SERVER)).toEqual([]);

    host.send(`${desktopControl("switch-1", { subtype: "set_model", model: NEON })}\n`);
    await until(() => host.started.length > 1, "the translator started");
    host.started[1]?.say('{"type":"system","subtype":"init"}');
    await until(() => seen().some((line) => line.includes('"subtype":"init"')), "the translator's output");

    await acceptSwitch(host.started[1], "switch-1");
    expect(seen().filter((line) => line.includes("ask-1"))).toEqual([]);
  });
});

test("a start that asks for no model and no effort leaves nothing, so no launch waits for it", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    const call = startCall("ask-1");
    program.say(call);
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const waited: number[] = [];
    await launchChild(store, NEON_LAUNCH, { waited });
    const answer = mcpReplyLine("ask-1", STARTED_TEXT);
    host.send(`${answer}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the answer reached the program");

    expect(seen()).toContain(call);
    expect(answersRead(program, "ask-1")[0]?.line).toBe(answer);
    expect(waited).toEqual([]);
    expect(leftIn(store)).toEqual([]);
  });
});
test("the notice says the model and effort the program last accepted, not those it refused or has yet to answer", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    const change = async (id: string, model: string, effort: string): Promise<void> => {
      const flags = { subtype: "apply_flag_settings", settings: { effortLevel: effort } };
      host.send(`${desktopControl(`model-${id}`, { subtype: "set_model", model })}\n`);
      host.send(`${desktopControl(`effort-${id}`, flags)}\n`);
      await untilRead(program, `effort-${id}`);
    };
    const answer = async (id: string, said: "success" | "error"): Promise<void> => {
      program.say(answerLine(`model-${id}`, said));
      program.say(answerLine(`effort-${id}`, said));
      await until(() => toldOf(seen(), `effort-${id}`).length === 1, "Desktop read the answers");
    };
    const noticed = async (ask: string): Promise<unknown> => {
      program.say(startCall(ask, { model: NEON }));
      await until(() => callsOn(seen(), SESSION_SERVER).at(-1)?.requestId === ask, "Desktop read the call");
      const notices = kept(store, "n");
      host.send(`${errorAnswer(ask, "not started")}\n`);
      await until(() => answersRead(program, ask).length === 1, "Desktop answered the call");
      return notices;
    };
    const launched = [{ askerModel: FABLE_LAUNCH, askerEffort: "high" }];
    const accepted = [{ askerModel: OPUS, askerEffort: "max" }];

    await change("1", OPUS, "max");
    expect(await noticed("ask-1")).toMatchObject(launched);
    await answer("1", "success");
    expect(await noticed("ask-2")).toMatchObject(accepted);
    await change("2", "claude-sonnet-5-5", "low");
    await answer("2", "error");
    expect(await noticed("ask-3")).toMatchObject(accepted);
  });
});

test("a notice precedes Desktop's call and disappears when its refusal reaches the program unchanged", async () => {
  await inAskerScene({ model: NEON_LAUNCH }, async ({ program, host, store, seen, keptAtStartCall }) => {
    const call = startCall("ask-1", { model: SOL, effort: "low" });
    program.say(call);
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    expect(callsOn(seen(), SESSION_SERVER)[0]?.args).toMatchObject({ model: SOL, title: TITLE });
    expect(seen()).toContain(call);
    expect(keptAtStartCall()?.filter((name) => name.startsWith("n."))).toHaveLength(1);
    expect(kept(store, "n")).toMatchObject([
      { asker: ASKER, title: TITLE, model: SOL, effort: "low", askerModel: NEON_LAUNCH, canApply: true },
    ]);
    const refusal = errorAnswer("ask-1", "start_session is not available on an automated turn.");
    host.send(`${refusal}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the refusal reached the program");

    expect(answersRead(program, "ask-1")[0]?.line).toBe(refusal);
    expect(leftIn(store)).toEqual([]);
  });
});
test("starts outside a fresh local launcher pass through without leaving records", async () => {
  for (const args of [
    { model: SOL, context: "fork" },
    { model: SOL, target: "ssh", host: "devbox" },
  ] as const) {
    await inAskerScene({ model: NEON_LAUNCH }, async ({ program, host, store, seen }) => {
      const call = startCall("ask-1", args);
      const label = JSON.stringify(args);
      program.say(call);
      await until(() => callsOn(seen(), SESSION_SERVER).length === 1, `Desktop read ${label}`);
      expect(seen(), label).toContain(call);
      const answer = mcpReplyLine("ask-1", STARTED_TEXT);
      host.send(`${answer}\n`);
      await until(() => answersRead(program, "ask-1").length === 1, `the answer reached ${label}`);
      expect(answersRead(program, "ask-1")[0]?.line, label).toBe(answer);
      expect(leftIn(store), label).toEqual([]);
    });
  }
});
