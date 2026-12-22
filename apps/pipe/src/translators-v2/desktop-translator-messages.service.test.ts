import { expect, test } from "bun:test";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import { openDesktop, user } from "./_desktop-session.ts";
import { DESKTOP_FULL_CATALOG, factEvent, makeFact, parseFrames } from "./_translator-test-fixtures.ts";
import { DesktopMessages } from "./desktop-translator-messages.service.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";

/*
 * Every message Desktop sends is answered once, whatever order the program's facts come in, and however often. The
 * first test is the machine's transition table; the second runs every order of up to four things that can happen.
 */

const UUID = "u-1";
const TAKEN_IN = "absorbed";

type Step = (messages: DesktopMessages) => unknown;
const enter: Step = (messages: DesktopMessages): void => messages.enter(UUID, "t1");
const giveBack: Step = (messages: DesktopMessages): void => messages.giveBack(UUID);
const dispatch: Step = (messages: DesktopMessages): void => messages.dispatch(UUID);
const settle: Step = (messages: DesktopMessages): boolean => messages.settle(UUID);
const endTurn: Step = (messages: DesktopMessages): boolean => messages.endTurn("t1", UUID);
const endOther: Step = (messages: DesktopMessages): boolean => messages.endTurn("t0", UUID);
const replaced: Step = (messages: DesktopMessages): readonly string[] => messages.abandon(true);
const closed: Step = (messages: DesktopMessages): readonly string[] => messages.abandon(false);

const TRANSITIONS: readonly {
  readonly from: string;
  readonly before: readonly Step[];
  readonly on: string;
  readonly step: Step;
  readonly gives: unknown;
  readonly isOwed: boolean;
}[] = [
  { from: "sent", before: [], on: "settle", step: settle, gives: true, isOwed: false },
  { from: "sent", before: [], on: "its turn's end", step: endTurn, gives: false, isOwed: true },
  { from: "sent", before: [], on: "a replacement", step: replaced, gives: [UUID], isOwed: false },
  { from: "sent", before: [], on: "the close", step: closed, gives: [UUID], isOwed: false },
  { from: "in a turn", before: [enter], on: "settle", step: settle, gives: false, isOwed: true },
  { from: "in a turn", before: [enter], on: "its turn's end", step: endTurn, gives: true, isOwed: false },
  { from: "in a turn", before: [enter], on: "another's end", step: endOther, gives: false, isOwed: true },
  {
    from: "given back",
    before: [enter, giveBack],
    on: "its turn's end",
    step: endTurn,
    gives: false,
    isOwed: true,
  },
  {
    from: "given back",
    before: [enter, giveBack],
    on: "a replacement",
    step: replaced,
    gives: [],
    isOwed: true,
  },
  {
    from: "given back",
    before: [enter, giveBack],
    on: "the close",
    step: closed,
    gives: [UUID],
    isOwed: false,
  },
  {
    from: "sent again",
    before: [giveBack, dispatch],
    on: "a replacement",
    step: replaced,
    gives: [UUID],
    isOwed: false,
  },
  { from: "answered", before: [settle], on: "settle", step: settle, gives: false, isOwed: false },
  {
    from: "answered",
    before: [settle, enter],
    on: "a turn's end",
    step: endTurn,
    gives: false,
    isOwed: false,
  },
  { from: "answered", before: [settle], on: "the close", step: closed, gives: [], isOwed: false },
];

for (const { from, before, on, step, gives, isOwed } of TRANSITIONS) {
  test(`a message ${from}, on ${on}`, () => {
    const messages = new DesktopMessages();
    messages.send({ uuid: UUID, line: "", isDesktops: true });
    for (const earlier of before) {
      earlier(messages);
    }
    expect(step(messages)).toEqual(gives);
    expect(messages.get(UUID) !== undefined).toBe(isOwed);
  });
}

function input(status: string, turn?: string): AdapterFact {
  return makeFact("i", "input", { payload: { input: UUID, status, ...(turn !== undefined && { turn }) } });
}
function opened(turn: string, opener: string | null): AdapterFact {
  return makeFact("o", "turnOpened", { payload: { turn, opener } });
}
function ended(turn: string, opener: string | null, status: string): AdapterFact {
  const payload: Fields = { turn, opener, contributors: [], unconfirmed: [], status, reply: null };
  return makeFact("e", "turnEnded", { payload });
}

const FACTS: Readonly<Record<string, AdapterFact>> = {
  accepted: input("accepted"),
  dispatched: input("dispatched"),
  requeued: input("requeued"),
  dropped: input("dropped"),
  uncertain: input("uncertain"),
  [TAKEN_IN]: input(TAKEN_IN, "t2"),
  opened: opened("t1", UUID),
  ended: ended("t1", UUID, "succeeded"),
  endedRequeued: ended("t1", UUID, "requeued"),
  openedOther: opened("t2", null),
  endedOther: ended("t2", null, "succeeded"),
};

type Happening = (session: TranslatorSession, at: number) => Promise<TranslatorOutput>;
const HAPPENINGS: Readonly<Record<string, Happening>> = {
  ...Object.fromEntries(
    Object.entries(FACTS).map(([name, fact]): [string, Happening] => [
      name,
      (session: TranslatorSession): Promise<TranslatorOutput> => session.onStream(factEvent(fact, 1)),
    ]),
  ),
  refused: (session: TranslatorSession): Promise<TranslatorOutput> =>
    session.onStream({
      kind: "outcome",
      child: 1,
      seq: 1,
      at: 1,
      receipt: { sender: "desktop", id: UUID, generation: 1, seq: 1, outcome: "refused" },
    }),
  replaced: (session: TranslatorSession, at: number): Promise<TranslatorOutput> =>
    session.replace(2 + at, DESKTOP_FULL_CATALOG),
};
const LONGEST = 4;

/** How often the message was answered over `order`, before the session closed and in all. */
async function answersOver(
  order: readonly string[],
): Promise<{ readonly before: number; readonly all: number }> {
  const session = await openDesktop();
  await session.onClient(user(UUID));
  const frames: string[] = [];
  for (const [at, name] of order.entries()) {
    frames.push(...((await HAPPENINGS[name]?.(session, at))?.frames ?? []));
  }
  const answers = (): number =>
    parseFrames(frames).filter((frame) => frame.type === "result" && frame.user_message_uuid === UUID).length;
  const before = answers();
  frames.push(...(await session.close()).frames);
  return { before, all: answers() };
}

test("no order of what can happen to a message answers it twice, or leaves it without an answer", async () => {
  const wrong: string[] = [];
  let orders: readonly (readonly string[])[] = [[]];
  for (let length = 0; length <= LONGEST; length += 1) {
    for (const order of orders) {
      const { before, all } = await answersOver(order);
      // One a turn took in along the way is answered with that turn.
      const mayBeSilent = order.includes(TAKEN_IN);
      if (before > 1 || all > 1 || (all === 0 && !mayBeSilent)) {
        wrong.push(`${order.join(" ")}: ${before} then ${all}`);
      }
    }
    orders = orders.flatMap((order) => Object.keys(HAPPENINGS).map((name) => [...order, name]));
  }
  expect(wrong).toEqual([]);
});
