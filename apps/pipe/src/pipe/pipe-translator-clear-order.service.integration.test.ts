import { expect, test } from "bun:test";
import {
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
 * A clear typed on a translated session while a turn runs waits for that turn's `result`, as Claude Code's queue holds
 * it, and what comes after it waits behind it and runs in the new conversation, in order (32-pipe-seats.md section
 * 2.1): a message too long to be read in one piece, such as a pasted image, and a line seatd puts in, such as another
 * session's message. A line seatd puts in is never read as a clear, whatever its words, so another session cannot
 * clear this one. A subagent's line that comes after its turn's `result` is part of no turn of the session's, so it
 * keeps no clear waiting.
 */

const SECOND = 2;
const PAUSE_FOR_LINE_MS = 30;
const PASTE_UUID = "0d1e2f30-0000-4000-8000-0000000000d1";
const PEER_UUID = "0d1e2f30-0000-4000-8000-0000000000e1";
const SEATD_LINE_ID = "41";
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

test("a line seatd puts in while a /clear waits runs after it in the new conversation, and is not read as a clear", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ daemon, host, running, first }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => inputOf(first).includes("Run the brief"), "the turn's message");
      await until(() => daemon.sent("pipeInput").length === 1, "asking seatd for lines");
      host.send(`${typed("/clear", '"priority":"next",')}\n`);
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      // Another session's message whose words are a clear, as seatd would put one in.
      const peerLine = typed("/clear", "", PEER_UUID);
      daemon.offer({ ok: true, result: { id: SEATD_LINE_ID, line: peerLine } });
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      expect(inputOf(first)).not.toContain(PEER_UUID);

      first?.say(resultOf(OLD_ID));
      await until(() => host.started.length === SECOND, "cleared after the turn's result");
      const [, fresh] = host.started;
      await until(() => inputOf(fresh).includes(PEER_UUID), "seatd's line reached the new conversation");
      expect(replayedLinesMatch(inputOf(fresh), INITIALIZE, [peerLine])).toBe(true);
      await until(
        () => daemon.sent("pipeInput").some((args) => args.written === SEATD_LINE_ID),
        "seatd told the line was written",
      );
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      expect(host.started.length).toBe(SECOND);
      expect(inputOf(first)).not.toContain(PEER_UUID);
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF], hasSeatdLines: true },
  );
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
      await until(() => host.started.length === SECOND, "cleared at once");
      const [, fresh] = host.started;
      expect(inputOf(first)).not.toContain("/clear");
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});
