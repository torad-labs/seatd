import { expect, test } from "bun:test";
import {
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
 * so a clear typed after it runs at once; a turn the program is running stays open until its own `result`.
 */

const SECOND = 2;
const PAUSE_FOR_LINE_MS = 30;
const QUEUED_UUID = "0d1e2f30-0000-4000-8000-0000000000f1";
const RUNNING = `{"type":"stream_event","event":{"type":"message_start"},"parent_tool_use_id":null,"session_id":"${OLD_ID}"}`;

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
    await until(() => host.started.length === SECOND, "cleared at once");
    host.started.at(-1)?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

for (const scene of [
  { what: "a message withdrawn behind a running turn", isCancelled: true },
  { what: "a withdrawal the program refused", isCancelled: false },
] as const) {
  test(`${scene.what} leaves the running turn open until its result`, async () => {
    await onSession(
      launchArgsOn(GEMINI),
      async ({ host, running, first }) => {
        first?.say(initOf(OLD_ID, GEMINI));
        await until(() => inputOf(first).includes("Run the brief"), "the turn's message");
        first?.say(RUNNING);
        host.send(`${typed("Look at the logs", '"priority":"next",', QUEUED_UUID)}\n`);
        await until(() => inputOf(first).includes(QUEUED_UUID), "the queued message reached the program");
        host.send(`${withdrawal(QUEUED_UUID)}\n`);
        await until(() => inputOf(first).includes('"cancel-1"'), "the withdrawal reached the program");
        first?.say(withdrawn(scene.isCancelled));

        host.send(`${typed("/clear", '"priority":"next",')}\n`);
        await Bun.sleep(PAUSE_FOR_LINE_MS);
        expect(host.started.length).toBe(1);
        first?.say(resultOf(OLD_ID));
        await until(() => host.started.length === SECOND, "cleared after the turn's result");
        host.started.at(-1)?.end({ code: 0, signal: undefined });
        expect(await running).toBe(0);
      },
      { firstLines: [BRIEF] },
    );
  });
}
