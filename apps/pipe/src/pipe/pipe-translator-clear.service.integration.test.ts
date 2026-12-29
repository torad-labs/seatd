import { expect, test } from "bun:test";
import {
  answerDrain,
  answerInitialize,
  BRIEF,
  CLEAR_UUID,
  CODEX,
  clearFramesOf,
  FABLE,
  freshIdOf,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  PERMISSION_ANSWER,
  PERMISSION_ASK,
  resultOf,
  resumingArgsOf,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { SCOPE, until } from "./_pipe-scene.ts";
import { acceptSwitch, replayedLinesMatch } from "./_pipe-switch-scene.ts";
import { INITIALIZE } from "./_pipe-turn-scene.ts";

/*
 * A `/clear` typed in a Desktop session that runs on a translator (Gemini through `--agy`, GPT through `--codex`)
 * leaves the person where a clear on Claude Code leaves them. Claude Code 2.1.336, measured: it moves to a new, empty
 * conversation and tells Desktop in this order: `conversation_reset` under the old conversation (trigger `clear`, the
 * typed message's uuid), `system:init` under the new one, the typed message echoed back, and a `result` under the new
 * one; `/reset` and `/new` do the same. A translator would pass the words on to its model as a prompt, which then
 * answers "Cleared" with the whole old conversation still in its context. So the launcher keeps the line from the
 * program and starts a fresh translator for the same model on a new conversation id, resuming nothing, and gives
 * Desktop those four frames, so Desktop follows the new conversation and a later model switch continues it. A clear
 * that comes while a turn runs (Desktop sends one at once only when the person sends it as "next") is run once that
 * turn's `result` has passed, as Claude Code runs it, and Desktop's other lines go on to the program meanwhile. A
 * session on plain Claude gets the line itself and clears natively.
 */

const SECOND = 2;
const THIRD = 3;
const CLEAR_FRAMES = 4;
const PAUSE_FOR_LINE_MS = 30;

for (const scene of [
  { family: "Gemini", model: GEMINI, mode: "--agy" },
  { family: "GPT", model: CODEX, mode: "--codex" },
] as const) {
  test(`a /clear typed on a ${scene.family} session moves it to a new conversation that a model switch continues`, async () => {
    await onSession(launchArgsOn(scene.model), async ({ host, running, first, seen }) => {
      expect(first?.argv).toContain(scene.mode);
      first?.say(initOf(OLD_ID, scene.model));
      await until(() => seen().length === 1, "the first conversation's init");

      host.send(`${typed("/clear")}\n`);
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "a fresh program for the same model");
      const [, fresh] = host.started;
      const newId = freshIdOf(fresh) ?? "";
      expect(newId).not.toBe("");
      expect(newId).not.toBe(OLD_ID);
      expect(fresh?.argv).toContain(scene.mode);
      expect(fresh?.argv).toContain(`--model=${scene.model}`);
      expect(resumingArgsOf(fresh)).toEqual([]);
      await until(() => inputOf(fresh).length > 0, "the fresh program's input");
      expect(replayedLinesMatch(inputOf(fresh), INITIALIZE, [])).toBe(true);
      expect(inputOf(first)).not.toContain("/clear");

      fresh?.say(initOf(newId, scene.model));
      answerInitialize(fresh);
      await until(() => clearFramesOf(seen()).length === CLEAR_FRAMES, "the clear's four frames");
      const [reset, init, echo, result] = clearFramesOf(seen());
      expect(reset).toMatchObject(
        JSON.parse(
          `{"type":"conversation_reset","trigger":"clear","user_message_uuid":"${CLEAR_UUID}","new_conversation_id":"${newId}","session_id":"${OLD_ID}"}`,
        ),
      );
      expect(init).toMatchObject(JSON.parse(`{"type":"system","subtype":"init","session_id":"${newId}"}`));
      expect(echo).toMatchObject(
        JSON.parse(`{"type":"user","uuid":"${CLEAR_UUID}","isReplay":true,"session_id":"${newId}"}`),
      );
      expect(result).toMatchObject(JSON.parse(`{"type":"result","is_error":false,"session_id":"${newId}"}`));

      host.send(`${SET_FABLE}\n`);
      await answerDrain(fresh);
      await until(() => host.started.length === THIRD, "switched to plain Claude");
      const [, , plain] = host.started;
      expect(plain?.argv).toContain(`--resume=${newId}`);
      await acceptSwitch(plain, "r-fable");
      plain?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    });
  });
}

test("/reset and /new, typed with words after them, clear a translated session as /clear does", async () => {
  for (const words of ["/reset", "/new  start over"]) {
    await onSession(launchArgsOn(GEMINI), async ({ host, running, first }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      host.send(`${typed(words)}\n`);
      await answerDrain(first);
      await until(() => host.started.length === SECOND, `cleared by ${words}`);
      const [, fresh] = host.started;
      expect(inputOf(first)).not.toContain(words);
      expect(freshIdOf(fresh)).toBeDefined();
      expect(resumingArgsOf(fresh)).toEqual([]);
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    });
  }
});

test("a /clear sent while a turn runs is run once that turn's result has passed, with Desktop's answers going on meanwhile", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first, seen }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => inputOf(first).includes("Run the brief"), "the turn's message");
      first?.say(PERMISSION_ASK);

      host.send(`${typed("/clear", '"priority":"next",')}\n${PERMISSION_ANSWER}\n`);
      await until(
        () => inputOf(first).includes('"ask-1"'),
        "the permission answer reached the running program",
      );
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      expect(host.started.length).toBe(1);
      expect(inputOf(first)).not.toContain("/clear");

      first?.say(resultOf(OLD_ID));
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared after the turn's result");
      const [, fresh] = host.started;
      const newId = freshIdOf(fresh) ?? "";
      expect(resumingArgsOf(fresh)).toEqual([]);
      fresh?.say(initOf(newId, GEMINI));
      await until(() => inputOf(fresh).length > 0, "the fresh program's input");
      answerInitialize(fresh);
      await until(() => clearFramesOf(seen()).length === CLEAR_FRAMES, "the clear's four frames");
      const turnEnd = seen().indexOf(resultOf(OLD_ID));
      const reset = seen().findIndex((line) => line.includes('"conversation_reset"'));
      expect(turnEnd).toBeGreaterThan(-1);
      expect(reset).toBeGreaterThan(turnEnd);
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("a /clear whose fresh program cannot start leaves the session on its conversation and says it was not cleared", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first, seen }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      host.send(`${typed("/clear")}\n`);
      await answerDrain(first);
      await until(() => host.started.length === THIRD, "rolled back");
      const [, , rolledBack] = host.started;
      expect(rolledBack?.argv).toContain(`--resume=${OLD_ID}`);
      expect(inputOf(rolledBack)).not.toContain("/clear");
      await until(
        () => seen().some((line) => line.includes("not cleared")),
        "Desktop told it was not cleared",
      );
      expect(seen().some((line) => line.includes('"conversation_reset"'))).toBe(false);
      const told: unknown = JSON.parse(seen().find((line) => line.includes("not cleared")) ?? "{}");
      expect(told).toMatchObject(JSON.parse(`{"type":"result","is_error":true,"session_id":"${OLD_ID}"}`));
      rolledBack?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    {
      onStart: (started: FakeProcess, index: number): void => {
        if (index === 1) {
          started.end({ code: 1, signal: undefined });
          return;
        }
        started.moveTo(SCOPE);
      },
    },
  );
});

test("a /clear typed on plain Claude goes to Claude Code, which clears it itself", async () => {
  const plainArgs = ["--input-format", "stream-json", `--model=${FABLE}`, `--resume=${OLD_ID}`];
  await onSession(plainArgs, async ({ host, running, first }) => {
    host.send(`${typed("/clear")}\n`);
    await until(() => inputOf(first).includes(typed("/clear")), "the clear reached Claude Code");
    await Bun.sleep(PAUSE_FOR_LINE_MS);
    expect(host.started.length).toBe(1);
    first?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
