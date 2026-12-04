import { expect, test } from "bun:test";
import {
  CLEAR_UUID,
  clearFramesOf,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  typed,
} from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { SCOPE, until } from "./_pipe-scene.ts";

/*
 * What Desktop is told of a clear on a translated session that did not go as typed says what happened
 * (32-pipe-seats.md section 2.1): a request of Desktop's the stopped program never answered was not done because the
 * conversation was cleared, not because a model was changed; and when neither a fresh translator nor the one before
 * could be started, the typed message is answered that the conversation was not cleared, not that a model was kept.
 * A fresh translator that took over is the clear done, even when it dies at once: Desktop is given what the clear owes
 * it, and nothing that says it was not cleared.
 */

const CONTEXT_ASK =
  '{"type":"control_request","request_id":"ctx-1","request":{"subtype":"get_context_usage"}}';
const SECOND = 2;
const THIRD = 3;

function wordsOf(line: string | undefined): string {
  return JSON.stringify(JSON.parse(line ?? "{}"));
}

test("a request of Desktop's the program never answered before a clear is said not done because the conversation was cleared", async () => {
  await onSession(launchArgsOn(GEMINI), async ({ host, running, first, seen }) => {
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${CONTEXT_ASK}\n`);
    await until(() => inputOf(first).includes('"ctx-1"'), "the request reached the program");

    host.send(`${typed("/clear")}\n`);
    await until(() => host.started.length === SECOND, "a fresh translator for the clear");
    await until(() => seen().some((line) => line.includes('"ctx-1"')), "the request answered");
    const answered = wordsOf(seen().find((line) => line.includes('"ctx-1"')));
    expect(answered).toContain('"subtype":"error"');
    expect(answered).toContain("conversation was cleared");
    expect(answered).not.toContain("model was changed");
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
