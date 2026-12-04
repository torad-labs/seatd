import { expect, test } from "bun:test";
import {
  BRIEF,
  FABLE,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  PERMISSION_ANSWER,
  PERMISSION_ASK,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { SCOPE, until } from "./_pipe-scene.ts";

type Scene = Parameters<Parameters<typeof onSession>[1]>[0];
const MESSAGE = "queued-M";
const LATER = "later-N";
const SET_GEMINI = `{"type":"control_request","request_id":"r-gemini","request":{"subtype":"set_model","model":"${GEMINI}"}}`;
const CANCEL =
  '{"type":"control_request","request_id":"withdraw-M","request":{"subtype":"cancel_async_message","message_uuid":"queued-M"}}';

function echoOf(uuid: string): string {
  return `{"type":"user","uuid":"${uuid}","isReplay":true,"session_id":"${OLD_ID}","message":{"role":"user","content":"${uuid}"}}`;
}

function resultFor(uuid: string): string {
  return `{"type":"result","subtype":"success","is_error":false,"session_id":"${OLD_ID}","user_message_uuid":"${uuid}","result":"finished ${uuid}"}`;
}

async function queueMessage(scene: Scene, model = GEMINI): Promise<void> {
  const { first, host, seen } = scene;
  first?.say(initOf(OLD_ID, model));
  await until(() => inputOf(first).includes(BRIEF), "the old program received the brief");
  first?.say(echoOf("brief-1"));
  first?.say(PERMISSION_ASK);
  await until(() => seen().includes(PERMISSION_ASK), "Desktop saw the running turn's question");
  host.send(`${typed("queued task", '"priority":"next",', MESSAGE)}\n`);
  await until(() => inputOf(first).includes(MESSAGE), "M was queued in the old program");
}

// The answer sent after the switch is a barrier: it must still reach the old program while the switch waits.
async function askToSwitch(scene: Scene, switchLine = SET_FABLE): Promise<void> {
  const { host, first } = scene;
  host.send(`${switchLine}\n${PERMISSION_ANSWER}\n`);
  await until(
    () => inputOf(first).includes(PERMISSION_ANSWER),
    "permission answer reached old program despite switch",
  );
}

/** A round trip proves that the old program, not just bytes still draining from its stdout, is live. */
async function oldProgramAnswers(scene: Scene, id: string): Promise<void> {
  const ask = `{"type":"control_request","request_id":"${id}","request":{"subtype":"get_context_usage"}}`;
  const answer = `{"type":"control_response","response":{"subtype":"success","request_id":"${id}"}}`;
  scene.host.send(`${ask}\n`);
  await until(() => inputOf(scene.first).includes(ask), "control request reached old program");
  scene.first?.say(answer);
  await until(() => scene.seen().includes(answer), "Desktop received the control answer");
}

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
      await until(() => inputOf(host.started[1]).includes(LATER), "later message reached the replacement");
      const [, fresh] = host.started;
      const answer = '{"type":"control_response","response":{"subtype":"success","request_id":"r-fable"}}';
      fresh?.say(answer);
      await until(() => seen().includes(answer), "Desktop received the model selection answer");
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

for (const source of [GEMINI, FABLE]) {
  test(`an accepted withdrawal on ${source} lets the switch proceed without a result for the withdrawn message`, async () => {
    await onSession(
      launchArgsOn(source),
      async (scene) => {
        const { first, host, seen, running } = scene;
        await queueMessage(scene, source);
        let change = SET_FABLE;
        let detail = '{"cancelled":true,"message_uuid":"queued-M"}';
        if (source === FABLE) {
          change = SET_GEMINI;
          detail = '{"cancelled":true}';
        }
        await askToSwitch(scene, change);
        host.send(`${CANCEL}\n`);
        await until(() => inputOf(first).includes(CANCEL), "withdrawal reached the original program");
        const answer = `{"type":"control_response","response":{"subtype":"success","request_id":"withdraw-M","response":${detail}}}`;
        first?.say(answer);
        first?.say(resultFor("brief-1"));
        await until(() => inputOf(host.started[1]).includes(change), "switched after the original turn");
        expect(seen()).toContain(answer);
        expect(seen().filter((line) => line.includes('"type":"result"'))).toEqual([resultFor("brief-1")]);
        expect(inputOf(host.started[1])).not.toContain(MESSAGE);
        host.started[1]?.end({ code: 0, signal: undefined });
        expect(await running).toBe(0);
      },
      { firstLines: [BRIEF] },
    );
  });
}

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
      await until(() => inputOf(host.started[1]).includes(SET_FABLE), "switched after both");
      expect(seen().filter((line) => line.includes('"type":"result"'))).toEqual([
        resultFor("brief-1"),
        resultFor(MESSAGE),
        resultFor("assigned-by-program"),
      ]);
      expect(inputOf(host.started[1])).not.toContain(anonymous);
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
    {
      firstLines: [BRIEF],
      onStart: (started: FakeProcess, index: number): void => {
        if (index === 0) {
          started.moveTo(SCOPE);
        } else {
          started.end({ code: 1, signal: undefined });
        }
      },
    },
  );
});
