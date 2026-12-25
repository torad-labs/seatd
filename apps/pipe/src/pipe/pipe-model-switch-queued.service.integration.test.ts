import { expect, test } from "bun:test";
import {
  answerDrain,
  BRIEF,
  FABLE,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  resultOf,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { SCOPE, until } from "./_pipe-scene.ts";
import {
  askToSwitch,
  echoOf,
  failNewPrograms,
  LATER,
  MESSAGE,
  oldProgramAnswers,
  queueMessage,
  resultFor,
  SET_GEMINI,
} from "./_pipe-switch-queued-scene.ts";
import { acceptSwitch } from "./_pipe-switch-scene.ts";

const SEATD_WORDS = "A message from another seat";
const SEATD_LINE = `{"type":"user","message":{"role":"user","content":"${SEATD_WORDS}"}}`;
const CANCEL =
  '{"type":"control_request","request_id":"withdraw-M","request":{"subtype":"cancel_async_message","message_uuid":"queued-M"}}';

test("a model switch lets the queued message finish once in the original program, then puts later input on the new model", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { first, host, seen, running } = scene;
      await queueMessage(scene);
      await askToSwitch(scene);
      host.send(`${typed("later task", "", LATER)}\n`);
      first?.say(resultFor("brief-1"));
      await until(() => seen().includes(resultFor("brief-1")), "the original turn's result");
      await oldProgramAnswers(scene, "between-turns");
      first?.say(echoOf(MESSAGE));
      await until(() => seen().includes(echoOf(MESSAGE)), "Desktop saw M start");
      await oldProgramAnswers(scene, "during-M");
      first?.say(resultFor(MESSAGE));
      await answerDrain(first);
      await until(() => inputOf(host.started[1]).includes(SET_FABLE), "the replacement read the switch");
      const [, fresh] = host.started;
      const answer = '{"type":"control_response","response":{"subtype":"success","request_id":"r-fable"}}';
      fresh?.say(answer);
      await until(() => seen().includes(answer), "Desktop received the model selection answer");
      await until(() => inputOf(fresh).includes(LATER), "later message reached the replacement");
      expect(seen().filter((line) => line.includes('"type":"result"'))).toEqual([
        resultFor("brief-1"),
        resultFor(MESSAGE),
      ]);
      expect(seen().indexOf(resultFor(MESSAGE))).toBeLessThan(seen().indexOf(answer));
      expect(inputOf(first).split(MESSAGE)).toHaveLength(2);
      expect(inputOf(first)).not.toContain(LATER);
      expect(inputOf(fresh)).toContain(SET_FABLE);
      expect(inputOf(fresh)).not.toContain(MESSAGE);
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("a translator that cannot confirm its queue is empty is switched from once every message it was given is over", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { first, host, seen, running } = scene;
      await queueMessage(scene);
      await askToSwitch(scene);
      host.send(`${typed("later task", "", LATER)}\n`);
      await answerDrain(first, false);
      first?.say(resultFor("brief-1"));
      first?.say(echoOf(MESSAGE));
      first?.say(resultFor("brief-1"));
      await until(() => seen().includes(echoOf(MESSAGE)), "Desktop saw M start");
      await oldProgramAnswers(scene, "during-M");
      expect(host.started).toHaveLength(1);
      first?.say(resultFor(MESSAGE));
      await until(() => host.started.length === 2, "the replacement started");
      await acceptSwitch(host.started[1], "r-fable");
      await until(() => inputOf(host.started[1]).includes(LATER), "later message reached the replacement");
      expect(inputOf(first)).not.toContain(LATER);
      expect(seen().join("\n")).not.toContain("not changed");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("a message seatd sent a translator that confirms nothing and names no message is over once its echo and result are read", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { daemon, first, host, seen, running } = scene;
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => inputOf(first).includes(BRIEF), "the translator read the first message");
      first?.say(echoOf("brief-1"));
      first?.say(resultFor("brief-1"));
      daemon.offer({ ok: true, result: { id: "7", line: SEATD_LINE } }, "pipeInput");
      await until(() => inputOf(first).includes(SEATD_WORDS), "the translator read seatd's message");
      host.send(`${SET_FABLE}\n`);
      await answerDrain(first, false);
      await oldProgramAnswers(scene, "still-running");
      expect(host.started).toHaveLength(1);
      first?.say(
        `{"type":"user","uuid":"named-by-it","isReplay":true,"session_id":"${OLD_ID}","message":{"role":"user","content":"${SEATD_WORDS}"}}`,
      );
      first?.say(resultOf(OLD_ID));
      await until(() => host.started.length === 2, "the replacement started");
      await acceptSwitch(host.started[1], "r-fable");
      await until(() => seen().some((line) => line.includes('"r-fable"')), "Desktop heard the switch");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF], hasSeatdLines: true },
  );
});

test("a confirmed withdrawal lets the switch proceed without a result for the withdrawn message", async () => {
  for (const [source, change, changeId, detail] of [
    [GEMINI, SET_FABLE, "r-fable", '{"cancelled":true,"message_uuid":"queued-M"}'],
    [FABLE, SET_GEMINI, "r-gemini", '{"cancelled":true}'],
  ] as const) {
    await onSession(
      launchArgsOn(source),
      async (scene) => {
        const { first, host, seen, running } = scene;
        await queueMessage(scene, source);
        await askToSwitch(scene, change);
        host.send(`${CANCEL}\n`);
        await until(() => inputOf(first).includes(CANCEL), `withdrawal reached ${source}`);
        const answer = `{"type":"control_response","response":{"subtype":"success","request_id":"withdraw-M","response":${detail}}}`;
        first?.say(answer);
        first?.say(resultFor("brief-1"));
        if (source === GEMINI) {
          await answerDrain(first);
        }
        await until(
          () => inputOf(host.started[1]).includes(change),
          `switched from ${source} after the original turn`,
        );
        expect(seen(), source).toContain(answer);
        expect(
          seen().filter((line) => line.includes('"type":"result"')),
          source,
        ).toEqual([resultFor("brief-1")]);
        expect(inputOf(host.started[1]), source).not.toContain(MESSAGE);
        await acceptSwitch(host.started[1], changeId);
        host.started[1]?.end({ code: 0, signal: undefined });
        expect(await running, source).toBe(0);
      },
      { firstLines: [BRIEF] },
    );
  }
});

test("a failed replacement rolls back without replaying the queued message or losing its result", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { first, host, seen, running } = scene;
      await queueMessage(scene);
      await askToSwitch(scene);
      host.send(`${typed("later task", "", LATER)}\n`);
      first?.say(resultFor("brief-1"));
      first?.say(echoOf(MESSAGE));
      first?.say(resultFor(MESSAGE));
      await answerDrain(first);
      await until(
        () => seen().some((line) => line.includes('"r-fable"')),
        "Desktop received the model switch failure",
      );
      const told = seen();
      expect(told.filter((line) => line.includes('"type":"result"'))).toEqual([
        resultFor("brief-1"),
        resultFor(MESSAGE),
      ]);
      expect(told.at(-1)).toContain('"subtype":"error"');
      const [, failed, rollback] = host.started;
      expect(inputOf(failed)).not.toContain(MESSAGE);
      await until(() => inputOf(rollback).includes(LATER), "later task reached the rollback");
      expect(inputOf(first)).not.toContain(LATER);
      expect(inputOf(failed)).not.toContain(LATER);
      expect(inputOf(rollback).split(LATER)).toHaveLength(2);
      expect(inputOf(rollback)).not.toContain(MESSAGE);
      rollback?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    {
      firstLines: [BRIEF],
      onStart: (started: FakeProcess, index: number): void => {
        if (index === 1) {
          started.end({ code: 1, signal: undefined });
        } else {
          started.moveTo(SCOPE);
        }
      },
    },
  );
});

test("a switch requested between results waits for both messages left in the queue, including an anonymous one", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { first, host, seen, running } = scene;
      await queueMessage(scene);
      const anonymous = '{"type":"user","message":{"role":"user","content":"also queued"}}';
      host.send(`${anonymous}\n`);
      await until(() => inputOf(first).includes(anonymous), "both messages went in");
      // A tool result also has type "user" and an unfamiliar uuid. It is not the echo of the anonymous input.
      first?.say(
        '{"type":"user","uuid":"tool-frame","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tool-1","content":"done"}]}}',
      );
      first?.say(resultFor("brief-1"));
      await until(() => seen().includes(resultFor("brief-1")), "the old result arrived before the switch");
      await askToSwitch(scene);
      first?.say(echoOf(MESSAGE));
      first?.say(resultFor(MESSAGE));
      await oldProgramAnswers(scene, "after-M");
      first?.say(
        '{"type":"user","uuid":"assigned-by-program","isReplay":true,"message":{"role":"user","content":"also queued"}}',
      );
      first?.say(resultFor("assigned-by-program"));
      await answerDrain(first);
      await until(() => inputOf(host.started[1]).includes(SET_FABLE), "switched after both");
      expect(seen().filter((line) => line.includes('"type":"result"'))).toEqual([
        resultFor("brief-1"),
        resultFor(MESSAGE),
        resultFor("assigned-by-program"),
      ]);
      expect(inputOf(host.started[1])).not.toContain(anonymous);
      await acceptSwitch(host.started[1], "r-fable");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("when neither replacement nor rollback starts, Desktop keeps M's success and gets one failed switch answer", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { first, seen, running } = scene;
      await queueMessage(scene);
      await askToSwitch(scene);
      first?.say(resultFor("brief-1"));
      first?.say(echoOf(MESSAGE));
      first?.say(resultFor(MESSAGE));
      await answerDrain(first);
      expect(await running).not.toBe(0);
      expect(seen().filter((line) => line.includes('"type":"result"'))).toEqual([
        resultFor("brief-1"),
        resultFor(MESSAGE),
      ]);
      const answers = seen().filter((line) => line.includes('"r-fable"'));
      expect(answers).toHaveLength(1);
      expect(answers[0]).toContain('"subtype":"error"');
      expect(seen().at(-1)).toBe(answers[0]);
    },
    { firstLines: [BRIEF], onStart: failNewPrograms },
  );
});
