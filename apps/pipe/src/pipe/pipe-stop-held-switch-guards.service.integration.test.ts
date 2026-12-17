import { expect, test } from "bun:test";
import {
  answerDrain,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import { until } from "./_pipe-scene.ts";
import { FORKED_ID, NEXT, NEXT_WORDS, onClaudeSession, resultsFor } from "./_pipe-switch-answer-scene.ts";

/*
 * When a Stop leaves the messages held behind a model switch to run (#119), through the whole launcher: the launcher
 * answers them as stopped only while the switch waits for its answer and no turn runs. A turn the new program runs
 * before it answers is the Stop's to end; a switch still waiting for the program before it to finish its queued work
 * has not reached its answer. Either way the held message runs once the switch is taken. The program that answers the
 * switch is plain Claude, the test's hand.
 */

const STOP = '{"type":"control_request","request_id":"stop-1","request":{"subtype":"interrupt"}}';
const STOP_TAKEN = '{"type":"control_response","response":{"subtype":"success","request_id":"stop-1"}}';
const FABLE_TAKEN = '{"type":"control_response","response":{"subtype":"success","request_id":"r-fable"}}';
const STOPPED = '"stop_reason":"cancelled"';
const LATER_WORDS = "Then this.";
const LATER = typed(LATER_WORDS, "", "later-1");
/** A turn plain Claude runs as it starts, before it answers the switch. */
const OWN_TURN = `{"type":"assistant","session_id":"${FORKED_ID}","message":{"role":"assistant","content":[{"type":"text","text":"Picking up."}]}}`;
const OWN_TURN_END = `{"type":"result","subtype":"success","is_error":false,"session_id":"${FORKED_ID}","result":"stopped"}`;

test("a Stop while the new program runs a turn before it answers the switch is that turn's: the held message runs once the switch is taken", async () => {
  await onClaudeSession(
    async (scene) => {
      const { host, seen } = scene;
      host.send(`${SET_FABLE}\n`);
      await until(() => inputOf(host.started[1]).includes('"r-fable"'), "plain Claude read the switch");
      const [, claude] = host.started;
      claude?.say(OWN_TURN);
      await until(() => seen().includes(OWN_TURN), "Desktop saw plain Claude's own turn");
      host.send(`${NEXT}\n${STOP}\n`);
      await until(() => inputOf(claude).includes('"stop-1"'), "the Stop reached the running turn");
      const hasNextWaited = !inputOf(claude).includes(NEXT_WORDS);
      claude?.say(STOP_TAKEN);
      claude?.say(OWN_TURN_END);
      claude?.say(FABLE_TAKEN);
      await until(() => seen().includes(FABLE_TAKEN), "Desktop heard the switch was taken");
      host.send(`${LATER}\n`);
      await until(() => inputOf(claude).includes(LATER_WORDS), "a later message reached plain Claude");
      expect(hasNextWaited).toBe(true);
      expect(inputOf(claude)).toContain(NEXT_WORDS);
      expect(resultsFor(seen(), "next-1").join()).not.toContain(STOPPED);
      claude?.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
    },
    { on: GEMINI },
  );
});

test("a Stop while the switch waits for the program before it to finish its queued work leaves the held message to run once the switch is taken", async () => {
  await onSession(launchArgsOn(GEMINI), async ({ first, host, running, seen }) => {
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${SET_FABLE}\n${NEXT}\n${STOP}\n`);
    await until(() => inputOf(first).includes('"stop-1"'), "the Stop reached the program before the switch");
    first?.say(STOP_TAKEN);
    await answerDrain(first);
    await until(() => inputOf(host.started[1]).includes('"r-fable"'), "plain Claude read the switch");
    const [, claude] = host.started;
    claude?.say(FABLE_TAKEN);
    await until(() => seen().includes(FABLE_TAKEN), "Desktop heard the switch was taken");
    host.send(`${LATER}\n`);
    await until(() => inputOf(claude).includes(LATER_WORDS), "a later message reached plain Claude");
    expect(inputOf(first)).not.toContain(NEXT_WORDS);
    expect(inputOf(claude)).toContain(NEXT_WORDS);
    expect(resultsFor(seen(), "next-1").join()).not.toContain(STOPPED);
    claude?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
