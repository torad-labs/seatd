import { expect, test } from "bun:test";
import {
  answerDrain,
  answerInitialize,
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
import { until } from "./_pipe-scene.ts";
import { NEXT, NEXT_WORDS, onClaudeSession, resultsFor } from "./_pipe-switch-answer-scene.ts";
import { FORKED_ID } from "./_pipe-switch-bridge.ts";

/*
 * Stop while a model switch is in progress (#119), through the whole launcher, in the wait the answer tests do not
 * reach: the switch away from a translator waiting for that translator to finish its queued work. With no turn
 * running, the messages the person sent before the Stop are each answered once as stopped, in the order sent, and
 * neither program is given them; one sent after the Stop runs. A turn running when the Stop comes is the Stop's to
 * end, in this wait and in the answer's (there, by a turn the new program is made to start on its own, a case built to
 * test the rule, not one seen from a real program), and what is held runs after it. The same holds while a typed
 * clear is in progress (#172): the messages held behind it are answered as stopped and the clear itself, asked for
 * before the Stop, finishes. The translators and plain Claude are the test's hand.
 */

const STOP = '{"type":"control_request","request_id":"stop-1","request":{"subtype":"interrupt"}}';
const STOP_TAKEN = '{"type":"control_response","response":{"subtype":"success","request_id":"stop-1"}}';
const FABLE_TAKEN = '{"type":"control_response","response":{"subtype":"success","request_id":"r-fable"}}';
const STOPPED = '"stop_reason":"cancelled"';
const OWNER = /"user_message_uuid":"(?<id>[^"]+)"/u;
const CLEAR = typed("/clear", "", "clear-1");
const NEXT_TWO_WORDS = "And then this.";
const NEXT_TWO = typed(NEXT_TWO_WORDS, "", "next-2");
const LATER_WORDS = "Then this.";
const LATER = typed(LATER_WORDS, "", "later-1");
/** Sent with Send Now. */
const LATER_NOW = typed(LATER_WORDS, '"priority":"now",', "later-1");
const FIRST = typed("Run the brief.", "", "first-1");
const FIRST_ECHO = `{"type":"user","uuid":"first-1","isReplay":true,"session_id":"${OLD_ID}","message":{"role":"user","content":"Run the brief."}}`;
const FIRST_RESULT = `{"type":"result","subtype":"success","is_error":false,"session_id":"${OLD_ID}","user_message_uuid":"first-1","result":"stopped"}`;
/**
 * A turn plain Claude runs as it starts, before it answers the switch. It tests the rule that a running turn keeps the
 * Stop; no real program has been seen to start a turn of its own before it answers a switch.
 */
const OWN_TURN = `{"type":"assistant","session_id":"${FORKED_ID}","message":{"role":"assistant","content":[{"type":"text","text":"Picking up."}]}}`;
const OWN_TURN_END = `{"type":"result","subtype":"success","is_error":false,"session_id":"${FORKED_ID}","result":"stopped"}`;

type Session = Parameters<Parameters<typeof onSession>[1]>[0];

/** The translator answers the switch's drain; plain Claude, started for the switch, takes it. Plain Claude, returned. */
async function switchIsTaken(session: Session): Promise<Session["first"]> {
  const { first, host, seen } = session;
  await answerDrain(first);
  await until(() => inputOf(host.started[1]).includes('"r-fable"'), "plain Claude read the switch");
  const [, claude] = host.started;
  claude?.say(FABLE_TAKEN);
  await until(() => seen().includes(FABLE_TAKEN), "Desktop heard the switch was taken");
  return claude;
}

/** Ends the session on plain Claude: what the launcher exits with. */
async function endOn(session: Session, claude: Session["first"]): Promise<number> {
  claude?.end({ code: 0, signal: undefined });
  return await session.running;
}

test("a Stop while the switch waits for the translator before it, nothing running, stops the held message, which neither program is given", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${SET_FABLE}\n${NEXT}\n${STOP}\n`);
    await until(() => inputOf(first).includes('"stop-1"'), "the Stop reached the translator");
    first?.say(STOP_TAKEN);
    const claude = await switchIsTaken(session);
    host.send(`${LATER}\n`);
    await until(() => inputOf(claude).includes(LATER_WORDS), "a later message reached plain Claude");
    expect(inputOf(first)).not.toContain(NEXT_WORDS);
    expect(inputOf(claude)).not.toContain(NEXT_WORDS);
    expect(resultsFor(seen(), "next-1")).toEqual([expect.stringContaining(STOPPED)]);
    expect(await endOn(session, claude)).toBe(0);
  });
});

test("in the translator's wait, two held messages are each stopped once in the order sent, and one sent with Send Now after the Stop runs", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${SET_FABLE}\n${NEXT}\n${NEXT_TWO}\n${STOP}\n`);
    await until(() => inputOf(first).includes('"stop-1"'), "the Stop reached the translator");
    first?.say(STOP_TAKEN);
    host.send(`${LATER_NOW}\n`);
    const claude = await switchIsTaken(session);
    await until(
      () => inputOf(claude).includes(LATER_WORDS),
      "the message sent after the Stop reached plain Claude",
    );
    const results = resultsFor(seen());
    expect(results.map((line) => OWNER.exec(line)?.groups?.id)).toEqual(["next-1", "next-2"]);
    expect(results).toEqual([expect.stringContaining(STOPPED), expect.stringContaining(STOPPED)]);
    expect(`${inputOf(first)}${inputOf(claude)}`).not.toContain(NEXT_WORDS);
    expect(`${inputOf(first)}${inputOf(claude)}`).not.toContain(NEXT_TWO_WORDS);
    expect(await endOn(session, claude)).toBe(0);
  });
});

test("a Stop while the switch waits for the translator's running turn is that turn's: the held message runs once the switch is taken", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${FIRST}\n`);
    await until(() => inputOf(first).includes("first-1"), "the translator read the first message");
    first?.say(FIRST_ECHO);
    await until(() => seen().includes(FIRST_ECHO), "Desktop saw the turn begin");
    host.send(`${SET_FABLE}\n${NEXT}\n${STOP}\n`);
    await until(() => inputOf(first).includes('"stop-1"'), "the Stop reached the running turn");
    first?.say(STOP_TAKEN);
    first?.say(FIRST_RESULT);
    const claude = await switchIsTaken(session);
    host.send(`${LATER}\n`);
    await until(() => inputOf(claude).includes(LATER_WORDS), "a later message reached plain Claude");
    expect(inputOf(claude)).toContain(NEXT_WORDS);
    expect(resultsFor(seen(), "next-1").join()).not.toContain(STOPPED);
    expect(await endOn(session, claude)).toBe(0);
  });
});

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

test("a Stop with nothing running while a typed clear waits stops the message held behind it once, the clear finishes, and neither program is given the message", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${CLEAR}\n${NEXT}\n${STOP}\n`);
    await until(() => inputOf(first).includes('"stop-1"'), "the Stop reached the translator");
    first?.say(STOP_TAKEN);
    await answerDrain(first);
    await until(() => inputOf(host.started[1]).length > 0, "the fresh translator read its initialize");
    const [, fresh] = host.started;
    fresh?.say(initOf(freshIdOf(fresh) ?? "", GEMINI));
    answerInitialize(fresh);
    await until(() => resultsFor(seen(), "clear-1").length > 0, "Desktop heard the clear finish");
    host.send(`${LATER}\n`);
    await until(() => inputOf(fresh).includes(LATER_WORDS), "a later message reached the fresh translator");
    expect(resultsFor(seen(), "next-1")).toEqual([expect.stringContaining(STOPPED)]);
    expect(resultsFor(seen(), "clear-1")).toEqual([expect.not.stringContaining(STOPPED)]);
    expect(seen().filter((line) => line.includes('"conversation_reset"'))).toHaveLength(1);
    expect(inputOf(first)).not.toContain(NEXT_WORDS);
    expect(inputOf(fresh)).not.toContain(NEXT_WORDS);
    expect(await endOn(session, fresh)).toBe(0);
  });
});

test("a Stop while a typed clear waits for the translator's running turn is that turn's: the held message runs on the fresh conversation", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    host.send(`${FIRST}\n`);
    await until(() => inputOf(first).includes("first-1"), "the translator read the first message");
    first?.say(FIRST_ECHO);
    await until(() => seen().includes(FIRST_ECHO), "Desktop saw the turn begin");
    host.send(`${CLEAR}\n${NEXT}\n${STOP}\n`);
    await until(() => inputOf(first).includes('"stop-1"'), "the Stop reached the running turn");
    first?.say(STOP_TAKEN);
    first?.say(FIRST_RESULT);
    await answerDrain(first);
    await until(() => inputOf(host.started[1]).length > 0, "the fresh translator read its initialize");
    const [, fresh] = host.started;
    fresh?.say(initOf(freshIdOf(fresh) ?? "", GEMINI));
    answerInitialize(fresh);
    await until(() => inputOf(fresh).includes(NEXT_WORDS), "the held message reached the fresh translator");
    expect(resultsFor(seen(), "next-1").join()).not.toContain(STOPPED);
    expect(await endOn(session, fresh)).toBe(0);
  });
});
