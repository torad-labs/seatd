import { expect, test } from "bun:test";
import {
  answerDrain,
  BRIEF,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  resultOf,
  typed,
} from "./_pipe-clear-scene.ts";
import { until } from "./_pipe-scene.ts";

/*
 * A message withdrawn (`cancel_async_message`) before the program started it owes no `result` (32-pipe-seats.md
 * section 2.1): the translators answer `cancelled: true` with the message's uuid (`acp-inbox-cancel.service.ts`,
 * `codex-session-commands.service.ts`) and write nothing more for it, as Claude Code writes nothing more for a queued
 * message it takes back. A turn the launcher saw open only because that message went to the program is then closed,
 * so a clear typed after it runs at once; a turn the program is running stays open until its own `result`, and a
 * message the program would not give back still runs before the clear.
 */

const SECOND = 2;
const PAUSE_FOR_LINE_MS = 30;
const QUEUED_UUID = "0d1e2f30-0000-4000-8000-0000000000f1";
/** The program's echo of the brief, the first line of the turn it starts, as Claude Code writes it. */
const BRIEF_ECHO =
  '{"type":"user","uuid":"brief-1","isReplay":true,"message":{"role":"user","content":"Run the brief"}}';

function withdrawal(uuid: string): string {
  return `{"type":"control_request","request_id":"cancel-1","request":{"subtype":"cancel_async_message","message_uuid":"${uuid}"}}`;
}

/** The program's answer to the withdrawal, as the translators write it. */
function withdrawn(isCancelled: boolean): string {
  let answer = '{"cancelled":false}';
  if (isCancelled) {
    answer = `{"cancelled":true,"message_uuid":"${QUEUED_UUID}"}`;
  }
  return `{"type":"control_response","response":{"subtype":"success","request_id":"cancel-1","response":${answer}}}`;
}

test("a message withdrawn before the program started it keeps no turn open, so a /clear typed then runs at once", async () => {
  await onSession(launchArgsOn(GEMINI), async ({ host, running, first }) => {
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${typed("Look at the logs", "", QUEUED_UUID)}\n`);
    await until(() => inputOf(first).includes(QUEUED_UUID), "the message reached the program");
    host.send(`${withdrawal(QUEUED_UUID)}\n`);
    await until(() => inputOf(first).includes('"cancel-1"'), "the withdrawal reached the program");
    first?.say(withdrawn(true));

    host.send(`${typed("/clear")}\n`);
    await answerDrain(first);
    await until(() => host.started.length === SECOND, "cleared at once");
    host.started.at(-1)?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

/** A message is queued behind the brief's running turn and withdrawn, the program answering `isCancelled`, then a clear is typed. */
async function withdrawThenClear(
  scene: { readonly host: { send(text: string): void }; readonly first: Parameters<typeof inputOf>[0] },
  isCancelled: boolean,
): Promise<void> {
  const { host, first } = scene;
  first?.say(initOf(OLD_ID, GEMINI));
  await until(() => inputOf(first).includes("Run the brief"), "the turn's message");
  first?.say(BRIEF_ECHO);
  host.send(`${typed("Look at the logs", '"priority":"next",', QUEUED_UUID)}\n`);
  await until(() => inputOf(first).includes(QUEUED_UUID), "the queued message reached the program");
  host.send(`${withdrawal(QUEUED_UUID)}\n`);
  await until(() => inputOf(first).includes('"cancel-1"'), "the withdrawal reached the program");
  first?.say(withdrawn(isCancelled));
  host.send(`${typed("/clear", '"priority":"next",')}\n`);
  await Bun.sleep(PAUSE_FOR_LINE_MS);
}

test("a message withdrawn behind a running turn keeps the /clear waiting until the running turn's result", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { host, running, first } = scene;
      await withdrawThenClear(scene, true);
      expect(host.started.length).toBe(1);
      first?.say(resultOf(OLD_ID));
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared after the running turn's result");
      host.started.at(-1)?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("a withdrawal the program refused keeps the /clear waiting until the message's own turn", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { host, running, first } = scene;
      await withdrawThenClear(scene, false);
      first?.say(resultOf(OLD_ID));
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      expect(host.started.length).toBe(1);
      first?.say(
        `{"type":"user","uuid":"${QUEUED_UUID}","isReplay":true,"message":{"role":"user","content":"x"}}`,
      );
      first?.say(resultOf(OLD_ID));
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared after the message's own turn");
      host.started.at(-1)?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});
