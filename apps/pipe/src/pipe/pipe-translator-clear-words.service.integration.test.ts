import { expect, test } from "bun:test";
import {
  answerDrain,
  answerInitialize,
  BRIEF,
  CLEAR_UUID,
  clearFramesOf,
  FABLE,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  PERMISSION_ANSWER,
  PERMISSION_ASK,
  resultOf,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { SCOPE, until } from "./_pipe-scene.ts";
import { EXIT_REPORT_MS } from "./pipe-exit-report.service.ts";

/*
 * What Desktop is told of a clear on a translated session that did not go as typed says what happened
 * (32-pipe-seats.md section 2.1): a request of Desktop's the stopped program never answered was not done because the
 * conversation was cleared, not because a model was changed; and when neither a fresh translator nor the one before
 * could be started, the typed message is answered that the conversation was not cleared, not that a model was kept.
 * A fresh translator that took over is the clear done, even when it dies at once or seatd never hears of it: Desktop is
 * given what the clear owes it, once, and nothing that says it was not cleared. A model switch whose program stopped
 * taking input at once never had the switch taken, so it goes back to the program it replaced, as a refusal does, and
 * Desktop is told the model was not changed; only when that program cannot take input either does the session end.
 */

const CONTEXT_ASK =
  '{"type":"control_request","request_id":"ctx-1","request":{"subtype":"get_context_usage"}}';
const SECOND = 2;
const THIRD = 3;
/** The clear's frames for Desktop: the reset, the typed message's echo and its `result`. */
const CLEAR_FRAMES = 3;

function wordsOf(line: string | undefined): string {
  return JSON.stringify(JSON.parse(line ?? "{}"));
}

test("a clear on a translator that cannot confirm its queue is empty runs once its turn is over", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, first, seen, running }) => {
      const next = typed("on the new conversation", "", "after-clear");
      host.send(`${typed("/clear")}\n${next}\n`);
      await answerDrain(first, false);
      first?.say(PERMISSION_ASK);
      host.send(`${PERMISSION_ANSWER}\n`);
      await until(() => inputOf(first).includes(PERMISSION_ANSWER), "the running turn goes on");
      expect(host.started).toHaveLength(1);
      first?.say(resultOf(OLD_ID));
      await until(() => host.started.length === SECOND, "a fresh translator once the turn is over");
      await until(
        () => inputOf(host.started[1]).includes('"initialize"'),
        "the fresh translator initialized",
      );
      answerInitialize(host.started[1]);
      await until(() => clearFramesOf(seen()).length === CLEAR_FRAMES, "Desktop was told of the clear");
      await until(() => inputOf(host.started[1]).includes(next), "the later message on the new conversation");
      expect(inputOf(first)).not.toContain(next);
      expect(seen().join("\n")).not.toContain("not cleared");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("a request of Desktop's the program never answered before a clear is asked of the fresh program, whose answer Desktop gets", async () => {
  await onSession(launchArgsOn(GEMINI), async ({ host, running, first, seen }) => {
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${CONTEXT_ASK}\n`);
    await until(() => inputOf(first).includes('"ctx-1"'), "the request reached the program");

    host.send(`${typed("/clear")}\n`);
    await answerDrain(first);
    await until(() => host.started.length === SECOND, "a fresh translator for the clear");
    await until(() => inputOf(host.started[1]).includes(CONTEXT_ASK), "the fresh translator was asked");
    const answer =
      '{"type":"control_response","response":{"subtype":"success","request_id":"ctx-1","response":{"tokens":0}}}';
    host.started[1]?.say(answer);
    await until(() => seen().some((line) => line.includes('"ctx-1"')), "the request answered");
    expect(seen().filter((line) => line.includes('"ctx-1"'))).toEqual([answer]);
    host.started.at(-1)?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a clear whose fresh translator and rollback both fail to start answers the typed message that it was not cleared", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first, seen }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      host.send(`${typed("/clear")}\n`);
      await answerDrain(first);
      await until(() => host.started.length === THIRD, "the fresh translator and the rollback tried");
      const code = await running;
      expect(code).not.toBe(0);
      const told = seen().find((line) => line.includes(`"user_message_uuid":"${CLEAR_UUID}"`));
      expect(JSON.parse(told ?? "{}")).toMatchObject(
        JSON.parse(`{"type":"result","is_error":true,"session_id":"${OLD_ID}"}`),
      );
      expect(wordsOf(told)).toContain("not cleared");
      expect(seen().join("\n")).not.toContain("model was not changed");
    },
    {
      onStart: (started: FakeProcess, index: number): void => {
        if (index > 0) {
          started.end({ code: 1, signal: undefined });
          return;
        }
        started.moveTo(SCOPE);
      },
    },
  );
});

test("a fresh translator that takes over and dies at once leaves Desktop the clear's echo and result, and no word that it was not cleared", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first, seen }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => seen().length === 1, "the first conversation's init");
      host.send(`${typed("/clear")}\n`);
      await answerDrain(first);
      expect(await running).not.toBe(0);
      const told = clearFramesOf(seen());
      expect(told).toMatchObject([
        JSON.parse('{"type":"conversation_reset"}'),
        JSON.parse(`{"type":"user","uuid":"${CLEAR_UUID}","isReplay":true}`),
        JSON.parse(`{"type":"result","is_error":false,"user_message_uuid":"${CLEAR_UUID}"}`),
      ]);
      expect(seen().join("\n")).not.toContain("not cleared");
    },
    {
      onStart: (started: FakeProcess, index: number): void => {
        started.moveTo(SCOPE);
        if (index > 0) {
          started.closeInput();
        }
      },
    },
  );
});

test("a fresh translator that took over before seatd could be told of it leaves Desktop one answer to the clear: that it cleared", async () => {
  let isClearing = false;
  let reports = 0;
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first, seen }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => seen().length === 1, "the first conversation's init");
      isClearing = true;
      host.send(`${typed("/clear")}\n`);
      await answerDrain(first);
      await running;
      const told = clearFramesOf(seen());
      expect(told).toMatchObject([
        JSON.parse('{"type":"conversation_reset"}'),
        JSON.parse(`{"type":"user","uuid":"${CLEAR_UUID}","isReplay":true}`),
        JSON.parse(`{"type":"result","is_error":false,"user_message_uuid":"${CLEAR_UUID}"}`),
      ]);
      expect(told).toHaveLength(CLEAR_FRAMES);
      expect(seen().join("\n")).not.toContain("not cleared");
    },
    {
      onStart: (started: FakeProcess): void => {
        started.moveTo(SCOPE);
      },
      // The launcher tells seatd it is replacing the program, then that the replacement took over: that one fails.
      sleep: (ms: number, scene: (ms: number) => Promise<void>): Promise<void> => {
        if (isClearing && ms === EXIT_REPORT_MS) {
          reports += 1;
          if (reports === SECOND) {
            return Promise.reject(new Error("seatd was not told of the replacement"));
          }
        }
        return scene(ms);
      },
    },
  );
});

test("a model switch whose new program stopped taking input at once goes back to the program it replaced", async () => {
  const nextWords = "What next?";
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first, seen }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => seen().length === 1, "the first conversation's init");
      host.send(`${SET_FABLE}\n${typed(nextWords, "", "next-1")}\n`);
      await answerDrain(first);
      await until(() => host.started.length === THIRD, "the program the switch replaced started again");
      const [, stopped, restarted] = host.started;
      expect(stopped?.signals).toContain("SIGTERM");
      expect(restarted?.argv).toContain("--agy");
      const answered = wordsOf(seen().find((line) => line.includes('"r-fable"')));
      expect(answered).toContain(`The program for ${FABLE} stopped before it took the switch`);
      expect(answered).toContain("the model was not changed");
      expect(seen().join("\n")).not.toContain("stopped as soon as it started");
      await until(
        () => inputOf(restarted).includes(nextWords),
        "the waiting message reached the program it replaced",
      );
      restarted?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    {
      onStart: (started: FakeProcess, index: number): void => {
        started.moveTo(SCOPE);
        if (index === 1) {
          started.closeInput();
        }
      },
    },
  );
});

test("a model switch whose new program and replaced program both stop taking input ends the session, saying neither could continue", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first, seen }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => seen().length === 1, "the first conversation's init");
      host.send(`${SET_FABLE}\n`);
      await answerDrain(first);
      expect(await running).not.toBe(0);
      const answered = wordsOf(seen().find((line) => line.includes('"r-fable"')));
      expect(answered).toContain(`The program for ${FABLE} stopped before it took the switch`);
      const neither = seen().filter((line) => line.includes("neither the program for"));
      expect(neither).toHaveLength(1);
      expect(neither[0]).toContain(
        `The session ended because neither the program for ${FABLE} nor the program before it could continue`,
      );
      expect(seen().join("\n")).not.toContain("stopped as soon as it started");
      expect(host.started).toHaveLength(THIRD);
    },
    {
      onStart: (started: FakeProcess, index: number): void => {
        started.moveTo(SCOPE);
        if (index > 0) {
          started.closeInput();
        }
      },
    },
  );
});
