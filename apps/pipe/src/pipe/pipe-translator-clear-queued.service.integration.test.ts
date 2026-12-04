import { expect, test } from "bun:test";
import {
  answerDrain,
  BRIEF,
  GEMINI,
  INITIALIZE,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  resultOf,
  typed,
} from "./_pipe-clear-scene.ts";
import { until } from "./_pipe-scene.ts";
import { replayedLinesMatch } from "./_pipe-switch-scene.ts";

/*
 * Messages the person sends while a turn runs, before a clear (32-pipe-seats.md section 2.1). The program queues each
 * and runs it after the running turn, or takes it into that turn; it shows Desktop each one it takes by echoing it
 * under its uuid (`isReplay`), as Claude Code (`replayMerged`) and the translators (`presentUserEntry`) do. Claude
 * Code runs a clear typed after them once they have run, so the launcher's clear waits for every message the program
 * still holds, not only the running turn: one that ran at the clear would be lost with the program the clear stops.
 */

const SECOND = 2;
const PAUSE_FOR_LINE_MS = 30;
const RUNNING = `{"type":"stream_event","event":{"type":"message_start"},"parent_tool_use_id":null,"session_id":"${OLD_ID}"}`;
const FIRST_UUID = "0d1e2f30-0000-4000-8000-0000000000b1";
const SECOND_UUID = "0d1e2f30-0000-4000-8000-0000000000b2";
const AFTER_UUID = "0d1e2f30-0000-4000-8000-0000000000b3";
const QUEUED = '"priority":"next",';
const BRIEF_UUID = "brief-1";

/** The program's echo of a message it took, as it shows Desktop one. */
function echoOf(uuid: string): string {
  return `{"type":"user","uuid":"${uuid}","session_id":"${OLD_ID}","isReplay":true,"message":{"role":"user","content":"queued"}}`;
}

/**
 * Desktop's messages go in while the brief's turn runs, then a clear is typed after them. The program starts the turn
 * with its echo of the brief, as Claude Code does, so the messages are told from the one that started it whichever the
 * launcher reads first.
 */
async function queueThenClear(
  scene: { readonly host: { send(text: string): void }; readonly first: Parameters<typeof inputOf>[0] },
  uuids: readonly string[],
): Promise<void> {
  const { host, first } = scene;
  first?.say(initOf(OLD_ID, GEMINI));
  await until(() => inputOf(first).includes("Run the brief"), "the turn's message");
  first?.say(echoOf(BRIEF_UUID));
  for (const uuid of uuids) {
    host.send(`${typed("Look at the logs", QUEUED, uuid)}\n`);
  }
  await until(() => uuids.every((uuid) => inputOf(first).includes(uuid)), "the queued messages went in");
  host.send(`${typed("/clear", QUEUED)}\n`);
  await Bun.sleep(PAUSE_FOR_LINE_MS);
}

test("a message queued behind the running turn runs before the /clear typed after it, in the conversation it was sent to", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { host, running, first } = scene;
      await queueThenClear(scene, [FIRST_UUID]);
      first?.say(resultOf(OLD_ID));
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      expect(host.started.length).toBe(1);

      first?.say(echoOf(FIRST_UUID));
      first?.say(RUNNING);
      first?.say(resultOf(OLD_ID));
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared once the queued message's turn ended");
      const [, fresh] = host.started;
      expect(inputOf(fresh)).not.toContain(FIRST_UUID);
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("two messages queued behind the running turn both run before the /clear typed after them", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { host, running, first } = scene;
      await queueThenClear(scene, [FIRST_UUID, SECOND_UUID]);
      first?.say(resultOf(OLD_ID));
      first?.say(echoOf(FIRST_UUID));
      first?.say(resultOf(OLD_ID));
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      expect(host.started.length).toBe(1);

      first?.say(echoOf(SECOND_UUID));
      first?.say(resultOf(OLD_ID));
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared once both had run");
      host.started.at(-1)?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("a message the program takes into the running turn keeps no turn open after that turn's result", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { host, running, first } = scene;
      await queueThenClear(scene, [FIRST_UUID]);
      first?.say(echoOf(FIRST_UUID));
      first?.say(resultOf(OLD_ID));
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared after the one turn's result");
      host.started.at(-1)?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("a message sent after the /clear goes to the new conversation once the messages queued before it have run", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { host, running, first } = scene;
      await queueThenClear(scene, [FIRST_UUID]);
      const after = typed("And now the new task", "", AFTER_UUID);
      host.send(`${after}\n`);
      first?.say(resultOf(OLD_ID));
      first?.say(echoOf(FIRST_UUID));
      first?.say(resultOf(OLD_ID));
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared");
      const [, fresh] = host.started;
      await until(
        () => inputOf(fresh).includes(AFTER_UUID),
        "the later message reached the new conversation",
      );
      expect(replayedLinesMatch(inputOf(fresh), INITIALIZE, [after])).toBe(true);
      expect(inputOf(first)).not.toContain(AFTER_UUID);
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("of two messages sent at once, the second keeps the turn open after the first's result, so a /clear then waits for it", async () => {
  await onSession(launchArgsOn(GEMINI), async ({ host, running, first }) => {
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${typed("First task", "", FIRST_UUID)}\n${typed("Second task", "", SECOND_UUID)}\n`);
    await until(() => inputOf(first).includes(SECOND_UUID), "both went in");
    first?.say(echoOf(FIRST_UUID));
    first?.say(RUNNING);
    host.send(`${typed("/clear", QUEUED)}\n`);
    first?.say(resultOf(OLD_ID));
    await Bun.sleep(PAUSE_FOR_LINE_MS);
    expect(host.started.length).toBe(1);

    first?.say(echoOf(SECOND_UUID));
    first?.say(resultOf(OLD_ID));
    await answerDrain(first);
    await until(() => host.started.length === SECOND, "cleared once the second had run");
    host.started.at(-1)?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("only distinct main-turn user echoes take identical anonymous admissions; tool, sidechain and duplicate replays do not", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first, seen }) => {
      const message = '{"role":"user","content":"same words"}';
      const anonymous = `{"type":"user","message":${message}}`;
      const merged = `{"type":"user","message":${message},"uuid":"merged","isReplay":true}`;
      const child = `{"type":"user","message":${message},"uuid":"side","isReplay":true,"parent_tool_use_id":"side-task"}`;
      const tool = `{"type":"user","message":${message},"uuid":"not-a-user-replay"}`;
      const unrelated = echoOf("other-origin");
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => inputOf(first).includes(BRIEF), "brief went in");
      first?.say(echoOf(BRIEF_UUID));
      await until(() => seen().includes(echoOf(BRIEF_UUID)), "brief started");
      host.send(`${anonymous}\n${anonymous}\n${typed("/clear")}\n`);
      await until(() => inputOf(first).split(anonymous).length - 1 === SECOND, "both copies admitted");
      for (const frame of [child, tool, unrelated, merged, merged, resultOf(OLD_ID)]) {
        first?.say(frame);
      }
      await until(() => seen().includes(resultOf(OLD_ID)), "brief and one merged copy finished");
      const barrier =
        '{"type":"control_request","request_id":"still-alive","request":{"subtype":"get_context_usage"}}';
      host.send(`${barrier}\n`);
      await until(
        () => host.started.length > 1 || inputOf(first).includes(barrier),
        "old program can still run the second copy",
      );
      expect(inputOf(first)).toContain(barrier);
      first?.say(merged.replace('"merged"', '"second-copy"'));
      first?.say(resultOf(OLD_ID));
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared after the second copy");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});
