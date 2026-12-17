import { expect, test } from "bun:test";
import {
  answerDrain,
  answerInitialize,
  CLEAR_UUID,
  clearFramesOf,
  FABLE,
  freshIdOf,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { SCOPE, until } from "./_pipe-scene.ts";
import { acceptSwitch } from "./_pipe-switch-scene.ts";

/*
 * What Desktop is owed for a clear on a translated session is the launcher's to give, whatever becomes of the fresh
 * translator that was to answer for it (32-pipe-seats.md section 2.1). Desktop holds the typed message's turn open until
 * a `result` names it and queues every later message behind it, and the clear's echo and `result` wait for the fresh
 * translator to answer the replayed `initialize`, which on Gemini takes seconds. Whatever replaces that translator
 * first, a model switch, another clear or a rollback, writes the echo and the `result` under the new conversation
 * before its own lines, and they are written once.
 */

const SECOND = 2;
const THIRD = 3;
const FOURTH = 4;
const SECOND_CLEAR = "0d1e2f30-0000-4000-8000-0000000000c2";

/** The lines Desktop was told that echo the typed message `uuid` back or end its turn. */
function answersTo(seen: readonly string[], uuid: string): readonly string[] {
  return seen.filter(
    (line) =>
      (line.includes('"isReplay":true') && line.includes(`"uuid":"${uuid}"`)) ||
      (line.startsWith('{"type":"result"') && line.includes(`"user_message_uuid":"${uuid}"`)),
  );
}

function echoOf(uuid: string, sessionId: string): unknown {
  return JSON.parse(`{"type":"user","uuid":"${uuid}","isReplay":true,"session_id":"${sessionId}"}`);
}

function endOf(uuid: string, sessionId: string): unknown {
  return JSON.parse(
    `{"type":"result","is_error":false,"user_message_uuid":"${uuid}","session_id":"${sessionId}"}`,
  );
}

function initFrameOf(sessionId: string, model: string): unknown {
  return JSON.parse(initOf(sessionId, model));
}

function resetOf(uuid: string, ids: { readonly from: string; readonly to: string }): unknown {
  return JSON.parse(
    `{"type":"conversation_reset","user_message_uuid":"${uuid}","session_id":"${ids.from}","new_conversation_id":"${ids.to}"}`,
  );
}

/** Types a clear, and has the fresh translator say its init and read the replayed `initialize`, unanswered. */
async function clearUnanswered(
  session: { readonly host: Host },
  clear: { readonly uuid: string; readonly startedAfter: number },
): Promise<{ readonly fresh: FakeProcess | undefined; readonly id: string }> {
  const { host } = session;
  host.send(`${typed("/clear", "", clear.uuid)}\n`);
  await answerDrain(host.started.at(-1));
  await until(() => host.started.length === clear.startedAfter, "a fresh translator for the clear");
  const fresh = host.started[clear.startedAfter - 1];
  const id = freshIdOf(fresh) ?? "";
  fresh?.say(initOf(id, GEMINI));
  await until(() => inputOf(fresh).length > 0, "the replayed initialize");
  return { fresh, id };
}

for (const scene of [
  { stops: "silently", answersAsItStops: false },
  { stops: "answering the replayed initialize as it stops", answersAsItStops: true },
] as const) {
  test(`a model switch before the fresh translator answers gives Desktop the clear's echo and result once, the translator ${scene.stops}`, async () => {
    await onSession(launchArgsOn(GEMINI), async (session) => {
      const { host, running, first, seen } = session;
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => seen().length === 1, "the first conversation's init");
      const cleared = await clearUnanswered(session, { uuid: CLEAR_UUID, startedAfter: SECOND });
      host.onSignal((process: FakeProcess, signal: string): void => {
        if (scene.answersAsItStops && process === cleared.fresh) {
          answerInitialize(process);
        }
        if (signal === "SIGTERM") {
          process.end({ code: undefined, signal: "SIGTERM" });
        }
      });

      host.send(`${SET_FABLE}\n`);
      await answerDrain(cleared.fresh);
      await until(() => host.started.length === THIRD, "switched to plain Claude");
      const [, , plain] = host.started;
      expect(plain?.argv).toContain(`--resume=${cleared.id}`);
      plain?.say(initOf(cleared.id, FABLE));
      await until(() => seen().some((line) => line.includes(`"model":"${FABLE}"`)), "plain Claude's init");

      expect(clearFramesOf(seen())).toMatchObject([
        resetOf(CLEAR_UUID, { from: OLD_ID, to: cleared.id }),
        initFrameOf(cleared.id, GEMINI),
        echoOf(CLEAR_UUID, cleared.id),
        endOf(CLEAR_UUID, cleared.id),
        initFrameOf(cleared.id, FABLE),
      ]);
      expect(answersTo(seen(), CLEAR_UUID)).toHaveLength(SECOND);
      await acceptSwitch(plain, "r-fable");
      plain?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    });
  });
}

test("two clears typed back to back each give Desktop their echo and result, under the conversation each began", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { running, first, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    await until(() => seen().length === 1, "the first conversation's init");
    const one = await clearUnanswered(session, { uuid: CLEAR_UUID, startedAfter: SECOND });
    const two = await clearUnanswered(session, { uuid: SECOND_CLEAR, startedAfter: THIRD });
    answerInitialize(two.fresh);
    await until(
      () => answersTo(seen(), SECOND_CLEAR).length === SECOND,
      "the second clear's echo and result",
    );

    expect(clearFramesOf(seen())).toMatchObject([
      resetOf(CLEAR_UUID, { from: OLD_ID, to: one.id }),
      initFrameOf(one.id, GEMINI),
      echoOf(CLEAR_UUID, one.id),
      endOf(CLEAR_UUID, one.id),
      resetOf(SECOND_CLEAR, { from: one.id, to: two.id }),
      initFrameOf(two.id, GEMINI),
      echoOf(SECOND_CLEAR, two.id),
      endOf(SECOND_CLEAR, two.id),
    ]);
    expect(answersTo(seen(), CLEAR_UUID)).toHaveLength(SECOND);
    two.fresh?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a second clear that is rolled back still gives Desktop the first clear's echo and result before saying it was not cleared", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (session) => {
      const { host, running, first, seen } = session;
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => seen().length === 1, "the first conversation's init");
      const one = await clearUnanswered(session, { uuid: CLEAR_UUID, startedAfter: SECOND });
      host.send(`${typed("/clear", "", SECOND_CLEAR)}\n`);
      await answerDrain(one.fresh);
      await until(() => host.started.length === FOURTH, "the second clear rolled back");
      const rolledBack = host.started.at(-1);
      expect(rolledBack?.argv).toContain(`--resume=${one.id}`);
      await until(
        () => answersTo(seen(), SECOND_CLEAR).length === 1,
        "Desktop told the second was not cleared",
      );

      expect(clearFramesOf(seen())).toMatchObject([
        resetOf(CLEAR_UUID, { from: OLD_ID, to: one.id }),
        initFrameOf(one.id, GEMINI),
        echoOf(CLEAR_UUID, one.id),
        endOf(CLEAR_UUID, one.id),
        JSON.parse(
          `{"type":"result","is_error":true,"user_message_uuid":"${SECOND_CLEAR}","session_id":"${one.id}"}`,
        ),
      ]);
      rolledBack?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    {
      onStart: (started: FakeProcess, index: number): void => {
        if (index === THIRD - 1) {
          started.end({ code: 1, signal: undefined });
          return;
        }
        started.moveTo(SCOPE);
      },
    },
  );
});
