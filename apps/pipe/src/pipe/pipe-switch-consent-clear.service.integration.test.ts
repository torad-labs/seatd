import { expect, test } from "bun:test";
import {
  answerDrain,
  answerInitialize,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import { cardsIn, isWithdrawn, pick, runs, untilAsked } from "./_pipe-consent-scene.ts";
import { until } from "./_pipe-scene.ts";
import { oldProgramAnswers } from "./_pipe-switch-queued-scene.ts";
import { acceptSwitch } from "./_pipe-switch-scene.ts";

/*
 * A clear typed on a translator that still runs background commands or subagents, which would end with it
 * (32-pipe-seats.md section 2.1): the person is asked as for a model switch, and what they type meanwhile waits for
 * the new conversation.
 */

const SERVER = { id: "bg-1", words: "bun run dev" };
const CLEAR = typed("/clear");
const NEXT = typed("Start over with this.", "", "next-1");
const THIRD = typed("And this.", "", "next-2");
const STOP = '{"type":"control_request","request_id":"stop-1","request":{"subtype":"interrupt"}}';

const THIRD_IN_ORDER = 3;

type Session = Parameters<Parameters<typeof onSession>[1]>[0];

/** The clear is made and the fresh translator gets the messages held behind it, where the session ends. */
async function endsCleared(session: Session, held: readonly string[]): Promise<number> {
  const { first, host, running } = session;
  await answerDrain(first);
  await until(() => host.started.length === 2, "a fresh translator started");
  const [, fresh] = host.started;
  await until(() => inputOf(fresh).includes('"initialize"'), "the fresh translator's input");
  answerInitialize(fresh);
  for (const uuid of held) {
    await until(() => inputOf(fresh).includes(uuid), `${uuid} reached the new conversation`);
  }
  fresh?.end({ code: 0, signal: undefined });
  return await running;
}

test("a clear that would end background work asks, and with Wait is made by itself, what was typed since going to the new conversation", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    await runs(session, [SERVER]);
    host.send(`${CLEAR}\n${NEXT}\n`);
    const card = await untilAsked(seen);
    expect(card).toMatchObject({ header: "Clear", labels: ["Wait", "Clear now"] });
    expect(card.question).toContain("bun run dev");
    pick(host, card, "Wait");
    host.send(`${THIRD}\n`);
    await oldProgramAnswers(session, "still-there");
    expect(host.started).toHaveLength(1);
    await runs(session, []);
    expect(await endsCleared(session, ["next-1", "next-2"])).toBe(0);
    expect(inputOf(first)).not.toContain("next-");
    expect(cardsIn(seen())).toHaveLength(1);
  });
});

test("Clear now clears the conversation though its command still runs", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    await runs(session, [SERVER]);
    host.send(`${CLEAR}\n`);
    pick(host, await untilAsked(seen), "Clear now");
    expect(await endsCleared(session, [])).toBe(0);
  });
});

test("a message typed after Stop took a clear's question away brings the question back", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    await runs(session, [SERVER]);
    host.send(`${CLEAR}\n`);
    const card = await untilAsked(seen);
    host.send(`${STOP}\n`);
    await until(() => isWithdrawn(seen(), card), "the question went");
    expect(cardsIn(seen())).toHaveLength(1);
    host.send(`${NEXT}\n`);
    pick(host, await untilAsked(seen, 2), "Clear now");
    expect(await endsCleared(session, ["next-1"])).toBe(0);
  });
});

test("a clear typed while a model switch waits runs first, and a model picked behind a waiting clear asks again", async () => {
  await onSession(launchArgsOn(GEMINI), async (session) => {
    const { first, host, seen, running } = session;
    first?.say(initOf(OLD_ID, GEMINI));
    await runs(session, [SERVER]);
    host.send(`${SET_FABLE}\n`);
    const change = await untilAsked(seen);
    host.send(`${CLEAR}\n`);
    const clear = await untilAsked(seen, 2);
    expect(isWithdrawn(seen(), change)).toBe(true);
    expect(clear.header).toBe("Clear");
    pick(host, clear, "Wait");
    await oldProgramAnswers(session, "waits");
    host.send(`${SET_FABLE.replace("r-fable", "r-again")}\n`);
    pick(host, await untilAsked(seen, THIRD_IN_ORDER), "Clear now");
    await answerDrain(first);
    await until(() => host.started.length === 2, "cleared");
    const [, fresh] = host.started;
    await until(() => inputOf(fresh).includes('"initialize"'), "the fresh translator's input");
    answerInitialize(fresh);
    await answerDrain(fresh);
    await until(
      () => host.started.length === THIRD_IN_ORDER,
      "the switch that waited is made after the clear",
    );
    expect(cardsIn(seen())).toHaveLength(THIRD_IN_ORDER);
    await acceptSwitch(host.started[2], "r-fable");
    host.started[2]?.end({ code: 0, signal: undefined });
    await running;
  });
});
