import { expect, test } from "bun:test";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import { openDesktop, user } from "./_desktop-session.ts";
import { DESKTOP_FULL_CATALOG, factEvent, makeFact, parseFrames } from "./_translator-test-fixtures.ts";
import { DesktopMessages } from "./desktop-translator-messages.service.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";

/*
 * Every message Desktop sends is answered once, whatever order the program's facts come in, and however often. The
 * ledger tests follow competing claims on a message; the session test runs every order of up to four events.
 */

const UUID = "u-1";
const TAKEN_IN = "absorbed";

test("only a turn that owns a message can settle it, and a late enter never reopens it", () => {
  const messages = new DesktopMessages();
  messages.send({ uuid: UUID, line: "", isDesktops: true });
  expect(messages.endTurn("t1", UUID)).toBe(false);
  expect(messages.get(UUID)).toBeDefined();
  expect(messages.settle(UUID)).toBe(true);
  expect(messages.get(UUID)).toBeUndefined();
  expect(messages.settle(UUID)).toBe(false);
  messages.enter(UUID, "t1");
  expect(messages.endTurn("t1", UUID)).toBe(false);
  expect(messages.get(UUID)).toBeUndefined();
  expect(messages.abandon(false)).toEqual([]);

  messages.send({ uuid: "next", line: "", isDesktops: true });
  messages.enter("next", "t2");
  expect(messages.settle("next")).toBe(false);
  expect(messages.get("next")?.turn).toBe("t2");
  expect(messages.endTurn("t1", "next")).toBe(false);
  expect(messages.get("next")?.turn).toBe("t2");
  expect(messages.endTurn("t2", "next")).toBe(true);
  expect(messages.get("next")).toBeUndefined();
});

test("replacement keeps only returned messages not yet dispatched; closing settles those too", () => {
  const messages = new DesktopMessages();
  for (const uuid of ["sent", "returned", "resent"]) {
    messages.send({ uuid, line: "", isDesktops: true });
  }
  messages.enter("returned", "t1");
  messages.giveBack("returned");
  expect(messages.endTurn("t1", "returned")).toBe(false);
  expect(messages.get("returned")?.isGivenBack).toBe(true);
  messages.giveBack("resent");
  messages.dispatch("resent");

  expect(messages.abandon(true)).toEqual(["sent", "resent"]);
  expect(messages.get("sent")).toBeUndefined();
  expect(messages.get("resent")).toBeUndefined();
  expect(messages.get("returned")?.isGivenBack).toBe(true);
  messages.send({ uuid: "new", line: "", isDesktops: true });
  expect(messages.abandon(false)).toEqual(["returned", "new"]);
  expect(messages.get("returned")).toBeUndefined();
  expect(messages.get("new")).toBeUndefined();
});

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
