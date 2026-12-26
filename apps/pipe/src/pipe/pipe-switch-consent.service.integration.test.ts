import { expect, test } from "bun:test";
import {
  answerDrain,
  FABLE,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  resultOf,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import { answersReadCheck, cardsIn, isWithdrawn, pick, runs, untilAsked } from "./_pipe-consent-scene.ts";
import { until } from "./_pipe-scene.ts";
import { oldProgramAnswers, SET_GEMINI } from "./_pipe-switch-queued-scene.ts";
import { acceptSwitch } from "./_pipe-switch-scene.ts";

/*
 * A model switch to another program while the running one has background commands or subagents, which would end with
 * it (32-pipe-seats.md section 2.1): the person is asked, on every route, and nothing ends unless they say so.
 */

const SERVER = { id: "bg-1", words: "bun run dev" };
const AGENT = { id: "bg-2", words: "Audit the docs", isAgent: true };
const OPUS = "claude-opus-5-5";
const SET_OPUS = `{"type":"control_request","request_id":"r-opus","request":{"subtype":"set_model","model":"${OPUS}"}}`;
const STOP = '{"type":"control_request","request_id":"stop-1","request":{"subtype":"interrupt"}}';
const STOP_TAKEN = '{"type":"control_response","response":{"subtype":"success","request_id":"stop-1"}}';
/** Each way off a program: the model it runs, the pick that leaves it, and the pick's request. */
const ROUTES = [
  { on: GEMINI, change: SET_FABLE, id: "r-fable", to: FABLE },
  { on: FABLE, change: SET_GEMINI, id: "r-gemini", to: GEMINI },
] as const;

const THIRD_CARD = 3;

type Session = Parameters<Parameters<typeof onSession>[1]>[0];

/** How often the translator was asked to finish what it was given. */
function drainsAsked(translator: Session["first"]): number {
  return inputOf(translator).split('"seatd_drain_before_replace"').length - 1;
}

/** What the running program answers before it may be replaced: a translator's drain, plain Claude's reading. */
async function clearsQueue(session: Session, on: string): Promise<void> {
  if (on === GEMINI) {
    await answerDrain(session.first);
  } else {
    await answersReadCheck(session.first);
  }
}

/** The replacement takes the switch and the session ends on it. */
async function endsOnReplacement(session: Session, requestId: string): Promise<number> {
  const [, next] = session.host.started;
  await acceptSwitch(next, requestId);
  await until(
    () => session.seen().some((line) => line.includes(`"${requestId}"`)),
    "Desktop heard the switch was made",
  );
  next?.end({ code: 0, signal: undefined });
  return await session.running;
}

test("a switch that would end background work asks, and with Wait is made by itself once the work ends", async () => {
  for (const { on, change, id, to } of ROUTES) {
    await onSession(launchArgsOn(on), async (session) => {
      const { first, host, seen } = session;
      first?.say(initOf(OLD_ID, on));
      await runs(session, [SERVER, AGENT]);
      host.send(`${change}\n`);
      const card = await untilAsked(seen);
      expect(card, on).toMatchObject({ header: "Switch", labels: ["Wait", "Switch now"] });
      expect(card.question, on).toContain("bun run dev, a subagent (Audit the docs)");
      expect(card.question, on).toContain(to);
      pick(host, card, "Wait");
      host.send(`${typed("Go on meanwhile.", "", "meanwhile")}\n`);
      await until(() => inputOf(first).includes("meanwhile"), "a message goes to the program that runs");
      first?.say(resultOf(OLD_ID));
      await runs(session, [AGENT]);
      await oldProgramAnswers(session, "still-there");
      expect(host.started, on).toHaveLength(1);
      expect(inputOf(first), on).not.toContain(id);

      await runs(session, []);
      await clearsQueue(session, on);
      await until(() => host.started.length === 2, `switched from ${on} by itself`);
      expect(cardsIn(seen()), on).toHaveLength(1);
      expect(await endsOnReplacement(session, id)).toBe(0);
    });
  }
});

test("Switch now ends the work the question named, and no program is given the answer", async () => {
  for (const { on, change, id } of ROUTES) {
    await onSession(launchArgsOn(on), async (session) => {
      const { first, host, seen } = session;
      first?.say(initOf(OLD_ID, on));
      await runs(session, [SERVER, AGENT]);
      host.send(`${change}\n`);
      const card = await untilAsked(seen);
      // Less than was named may have gone on running.
      await runs(session, [AGENT]);
      pick(host, card, "Switch now");
      if (on === GEMINI) {
        await answerDrain(first);
      }
      await until(() => host.started.length === 2, `switched from ${on}`);
      expect(cardsIn(seen()), on).toHaveLength(1);
      expect(host.started.map((each) => inputOf(each)).join(""), on).not.toContain(card.requestId);
      expect(await endsOnReplacement(session, id)).toBe(0);
    });
  }
});

test("Switch now is for the work the question named: with other work running by then, the person is asked again", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    await runs(session, [SERVER]);
    host.send(`${SET_FABLE}\n`);
    const early = await untilAsked(seen);
    await runs(session, [SERVER, AGENT]);
    const both = await untilAsked(seen, 2);
    expect(isWithdrawn(seen(), early)).toBe(true);
    expect(both.question).toContain("bun run dev, a subagent (Audit the docs)");
    // A late answer to the question that went is no answer to this one.
    pick(host, early, "Switch now");
    pick(host, both, "Switch now");
    await until(() => drainsAsked(first) === 1, "the translator is asked to finish what it was given");
    // The program starts another command before it is done with what it was given.
    await runs(session, [SERVER, AGENT, { id: "bg-3", words: "make release" }]);
    await answerDrain(first);
    const third = await untilAsked(seen, THIRD_CARD);
    expect(third.question).toContain("make release");
    expect(host.started).toHaveLength(1);
    await runs(session, []);
    await until(() => isWithdrawn(seen(), third), "nothing is left to ask about");
    await until(() => drainsAsked(first) === 2, "the translator is asked again, since it went on meanwhile");
    first?.end({ code: 0, signal: undefined });
    await session.running;
  });
});

test("a turn the program begins by itself when its work ends is not stopped by the switch that waited", async () => {
  await onSession(launchArgsOn(FABLE), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, FABLE));
    await runs(session, [SERVER]);
    host.send(`${SET_GEMINI}\n`);
    pick(host, await untilAsked(seen), "Wait");
    await runs(session, []);
    first?.say(
      `{"type":"system","subtype":"session_state_changed","state":"running","session_id":"${OLD_ID}"}`,
    );
    await answersReadCheck(first);
    await oldProgramAnswers(session, "mid-turn");
    expect(host.started).toHaveLength(1);
    first?.say(resultOf(OLD_ID));
    first?.say(`{"type":"system","subtype":"session_state_changed","state":"idle","session_id":"${OLD_ID}"}`);
    await until(() => host.started.length === 2, "switched after the turn");
    expect(seen().join("\n")).not.toContain("stopped");
    expect(await endsOnReplacement(session, "r-gemini")).toBe(0);
  });
});

test("a newer pick takes the place of one that waits, and picking the running model again leaves all as it is", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen, running } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    await runs(session, [SERVER]);
    host.send(`${SET_FABLE}\n`);
    const fable = await untilAsked(seen);
    host.send(`${SET_OPUS}\n`);
    const opus = await untilAsked(seen, 2);
    expect(isWithdrawn(seen(), fable)).toBe(true);
    expect(opus.question).toContain(OPUS);
    expect(seen().filter((line) => line.includes('"r-fable"'))).toEqual([
      expect.stringContaining("another choice was made"),
    ]);
    pick(host, opus, "Wait");
    host.send(`${SET_GEMINI}\n`);
    await until(() => inputOf(first).includes('"r-gemini"'), "the running program's own model goes to it");
    expect(seen().filter((line) => line.includes('"r-opus"'))).toEqual([
      expect.stringContaining("another choice was made"),
    ]);
    await runs(session, []);
    await oldProgramAnswers(session, "still-there");
    expect(host.started).toHaveLength(1);
    first?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("Stop takes the question away and ends nothing; the switch is made once the work ends", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    await runs(session, [SERVER]);
    host.send(`${SET_FABLE}\n`);
    const card = await untilAsked(seen);
    host.send(`${STOP}\n`);
    await until(() => isWithdrawn(seen(), card), "the question went");
    await until(() => inputOf(first).includes('"stop-1"'), "the program got the Stop");
    first?.say(STOP_TAKEN);
    await oldProgramAnswers(session, "still-there");
    expect(host.started).toHaveLength(1);
    await runs(session, []);
    await answerDrain(first);
    await until(() => host.started.length === 2, "switched once the work ended");
    expect(cardsIn(seen())).toHaveLength(1);
    expect(await endsOnReplacement(session, "r-fable")).toBe(0);
  });
});

test("a session that ends while the question is open closes the card and tells Desktop the switch was not made", async () => {
  await onSession(launchArgsOn(FABLE), async (session) => {
    const { first, host, seen, running } = session;
    first?.say(initOf(OLD_ID, FABLE));
    await runs(session, [SERVER]);
    host.send(`${SET_GEMINI}\n`);
    const card = await untilAsked(seen);
    first?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
    expect(isWithdrawn(seen(), card)).toBe(true);
    expect(seen().filter((line) => line.includes('"r-gemini"'))).toHaveLength(1);
    expect(host.started).toHaveLength(1);
  });
});

test("with nothing left running, a switch asks nothing", async () => {
  await onSession(launchArgsOn(FABLE), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, FABLE));
    await runs(session, [SERVER]);
    first?.say(
      `{"type":"system","subtype":"task_notification","task_id":"bg-1","session_id":"${OLD_ID}","status":"completed"}`,
    );
    await until(() => seen().some((line) => line.includes("task_notification")), "the command ended");
    host.send(`${SET_GEMINI}\n`);
    await until(() => host.started.length === 2, "switched at once");
    expect(cardsIn(seen())).toEqual([]);
    expect(await endsOnReplacement(session, "r-gemini")).toBe(0);
  });
});

test("the same model picked again after Wait asks again, and Switch now then switches", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    await runs(session, [SERVER]);
    host.send(`${SET_FABLE}\n`);
    pick(host, await untilAsked(seen), "Wait");
    await oldProgramAnswers(session, "waits");
    host.send(`${SET_FABLE.replace("r-fable", "r-again")}\n`);
    pick(host, await untilAsked(seen, 2), "Switch now");
    await answerDrain(first);
    await until(() => host.started.length === 2, "switched");
    expect(cardsIn(seen())).toHaveLength(2);
    expect(await endsOnReplacement(session, "r-again")).toBe(0);
  });
});
