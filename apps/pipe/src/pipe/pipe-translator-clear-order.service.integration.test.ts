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
import { replayedLinesMatch } from "./_pipe-switch-scene.ts";
import { INITIALIZE } from "./_pipe-turn-scene.ts";

/*
 * A clear typed on a translated session while a turn runs waits for that turn's `result`, as Claude Code's queue holds
 * it, and what comes after it waits behind it and runs in the new conversation, in order, a message too long to be
 * read in one piece, such as a pasted image, among them. With no clear waiting, such a message goes on to the program
 * as it comes, never held whole. A subagent's line that comes after its turn's `result` is part of no turn of the
 * session's, so it keeps no clear waiting.
 */

const SECOND = 2;
const PAUSE_FOR_LINE_MS = 30;
const PASTE_UUID = "0d1e2f30-0000-4000-8000-0000000000d1";
const FIRST_READ = 30_000;
const SECOND_READ = 70_000;
/** Half of a pasted message's words, so that the whole line is longer than 64 KiB. */
const PASTE_HALF_LENGTH = 40_000;
const PASTE_HALF = "i".repeat(PASTE_HALF_LENGTH);
const SUBAGENT_STEP = `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"sub_1","name":"Read","input":{}}]},"parent_tool_use_id":"toolu_task_1","session_id":"${OLD_ID}"}`;

test("a message over 64 KiB that comes in pieces after a waiting /clear runs after it, in the new conversation", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => inputOf(first).includes("Run the brief"), "the turn's message");
      host.send(`${typed("/clear", '"priority":"next",')}\n`);
      const pasted = typed(`${PASTE_HALF}${PASTE_HALF}`, "", PASTE_UUID);
      // Three reads, the second ending past 64 KiB with no line end yet.
      host.send(pasted.slice(0, FIRST_READ));
      host.send(pasted.slice(FIRST_READ, SECOND_READ));
      host.send(`${pasted.slice(SECOND_READ)}\n`);
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      expect(inputOf(first)).not.toContain(PASTE_UUID);

      first?.say(resultOf(OLD_ID));
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared after the turn's result");
      const [, fresh] = host.started;
      await until(
        () => inputOf(fresh).includes(PASTE_UUID),
        "the pasted message reached the new conversation",
      );
      expect(replayedLinesMatch(inputOf(fresh), INITIALIZE, [pasted])).toBe(true);
      expect(inputOf(first)).not.toContain(PASTE_UUID);
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("a message still coming when the running turn ends lets the waiting /clear run, and the rest of it follows", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => inputOf(first).includes("Run the brief"), "the turn's message");
      host.send(`${typed("/clear", '"priority":"next",')}\n`);
      const pasted = typed(`${PASTE_HALF}${PASTE_HALF}`, "", PASTE_UUID);
      host.send(pasted.slice(0, SECOND_READ));
      await Bun.sleep(PAUSE_FOR_LINE_MS);

      first?.say(resultOf(OLD_ID));
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared before the message's end came");
      const [, fresh] = host.started;
      host.send(`${pasted.slice(SECOND_READ)}\n`);
      await until(() => inputOf(fresh).includes(`${pasted}\n`), "the message reached the new conversation");
      expect(replayedLinesMatch(inputOf(fresh), INITIALIZE, [pasted])).toBe(true);
      expect(inputOf(first)).not.toContain(PASTE_UUID);
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("with no clear waiting, a message over 64 KiB goes on to the program as it comes, before its end has come", async () => {
  await onSession(launchArgsOn(GEMINI), async ({ host, running, first }) => {
    first?.say(initOf(OLD_ID, GEMINI));
    const pasted = typed(`${PASTE_HALF}${PASTE_HALF}`, "", PASTE_UUID);
    host.send(pasted.slice(0, SECOND_READ));
    await until(() => inputOf(first).includes(PASTE_UUID), "the message's start reached the program");
    host.send(`${pasted.slice(SECOND_READ)}\n`);
    await until(() => inputOf(first).includes(`${pasted}\n`), "the whole message reached the program");
    expect(inputOf(first).split(PASTE_UUID)).toHaveLength(SECOND);
    first?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a subagent's line after its turn's result keeps no turn open, so a /clear typed then runs at once", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ host, running, first }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => inputOf(first).includes("Run the brief"), "the turn's message");
      first?.say(resultOf(OLD_ID));
      first?.say(SUBAGENT_STEP);
      await Bun.sleep(PAUSE_FOR_LINE_MS);

      host.send(`${typed("/clear")}\n`);
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared at once");
      const [, fresh] = host.started;
      expect(inputOf(first)).not.toContain("/clear");
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});
