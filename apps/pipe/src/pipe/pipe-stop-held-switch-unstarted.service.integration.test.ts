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
import { answersTo, resultsFor } from "./_pipe-switch-answer-scene.ts";

/*
 * A Stop while a model switch is in progress and the translator before it holds a message `agy` has not been given
 * yet (#173). The translator counts no turn as running for that message (#159), so the launcher must not count it as
 * an open turn either: the Stop answers the message held behind the switch as stopped and passes on to the
 * translator, which answers the message it holds as stopped itself. A message the translator echoed for a turn keeps
 * the Stop as that turn's (see `pipe-stop-held-switch-guards.service.integration.test.ts`).
 */

const STOP = '{"type":"control_request","request_id":"stop-1","request":{"subtype":"interrupt"}}';
const STOP_TAKEN = '{"type":"control_response","response":{"subtype":"success","request_id":"stop-1"}}';
const FABLE_TAKEN = '{"type":"control_response","response":{"subtype":"success","request_id":"r-fable"}}';
const STOPPED = '"stop_reason":"cancelled"';
const FIRST_WORDS = "Run the brief.";
const FIRST = typed(FIRST_WORDS, "", "first-1");
/** What the translator answers a message it holds that `agy` was never given: a stopped result (#159). */
const FIRST_STOPPED = `{"type":"result","subtype":"success","is_error":false,"session_id":"${OLD_ID}","user_message_uuid":"first-1","result":"stopped","stop_reason":"cancelled"}`;
const NEXT_WORDS = "What next?";
const NEXT = typed(NEXT_WORDS, "", "next-1");
const FIRST_RUNNING = `{"type":"system","subtype":"session_state_changed","state":"running","session_id":"${OLD_ID}"}`;
const FIRST_IDLE = `{"type":"system","subtype":"session_state_changed","state":"idle","session_id":"${OLD_ID}"}`;
const FIRST_RESULT = `{"type":"result","subtype":"success","is_error":false,"session_id":"${OLD_ID}","user_message_uuid":"first-1","result":"stopped"}`;
const LATER_WORDS = "Then this.";
const LATER = typed(LATER_WORDS, "", "later-1");

test("a Stop while the switch waits for the translator before it, holding a message agy was not yet given, stops the held message too", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${FIRST}\n`);
    await until(() => inputOf(first).includes("first-1"), "the translator read the first message");
    // The translator holds the first message: it has not echoed it for a turn, so `agy` has not been given it.
    host.send(`${SET_FABLE}\n${NEXT}\n${STOP}\n`);
    await until(() => inputOf(first).includes('"stop-1"'), "the Stop reached the translator");
    first?.say(STOP_TAKEN);
    first?.say(FIRST_STOPPED);
    await answerDrain(first);
    await until(() => inputOf(host.started[1]).includes('"r-fable"'), "plain Claude read the switch");
    const [, claude] = host.started;
    claude?.say(FABLE_TAKEN);
    await until(() => seen().includes(FABLE_TAKEN), "Desktop heard the switch was taken");
    host.send(`${LATER}\n`);
    await until(() => inputOf(claude).includes(LATER_WORDS), "a later message reached plain Claude");
    expect(inputOf(first)).not.toContain(NEXT_WORDS);
    expect(inputOf(claude)).not.toContain(NEXT_WORDS);
    expect(resultsFor(seen(), "next-1")).toEqual([expect.stringContaining(STOPPED)]);
    expect(resultsFor(seen(), "first-1")).toEqual([expect.stringContaining(STOPPED)]);
    expect(resultsFor(seen(), "later-1").join()).not.toContain(STOPPED);
    expect(answersTo(seen(), "stop-1")).toEqual(["success"]);
    claude?.end({ code: 0, signal: undefined });
    expect(await session.running).toBe(0);
  });
});

test("a Stop while the translator reported running without echoing the message (as on an isGivenAgain retry) keeps the held message to run after the switch", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${FIRST}\n`);
    await until(() => inputOf(first).includes("first-1"), "the translator read the first message");
    first?.say(FIRST_RUNNING);
    await until(() => seen().includes(FIRST_RUNNING), "Desktop heard the translator began running");
    host.send(`${SET_FABLE}\n${NEXT}\n${STOP}\n`);
    await until(() => inputOf(first).includes('"stop-1"'), "the Stop reached the running translator");
    first?.say(STOP_TAKEN);
    first?.say(FIRST_RESULT);
    first?.say(FIRST_IDLE);
    await answerDrain(first);
    await until(() => inputOf(host.started[1]).includes('"r-fable"'), "plain Claude read the switch");
    const [, claude] = host.started;
    claude?.say(FABLE_TAKEN);
    await until(() => seen().includes(FABLE_TAKEN), "Desktop heard the switch was taken");
    host.send(`${LATER}\n`);
    await until(() => inputOf(claude).includes(LATER_WORDS), "a later message reached plain Claude");
    expect(inputOf(claude)).toContain(NEXT_WORDS);
    expect(resultsFor(seen(), "next-1").join()).not.toContain(STOPPED);
    expect(answersTo(seen(), "stop-1")).toEqual(["success"]);
    claude?.end({ code: 0, signal: undefined });
    expect(await session.running).toBe(0);
  });
});
