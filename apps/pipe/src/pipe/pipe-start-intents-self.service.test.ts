import { expect, test } from "bun:test";
import {
  AT_FABLE,
  CARD,
  intentWith,
  OTHER_CARD,
  OTHER_SESSION,
  sceneWith,
  storedIntent,
  writerOver,
} from "./_pipe-start-intents-scene.ts";
import { ASKER, CHILD, FABLE, NOW_MS, OPUS } from "./_pipe-start-scene.ts";
import { recordNameOf, SELF_TTL_MS } from "./pipe-start-intent.policy.ts";
import {
  forget,
  hasOpenRecords,
  keepUnder,
  leaveNotice,
  rivalCardsOf,
  saySelf,
  takeCard,
  withdraw,
} from "./pipe-start-intents.service.ts";

/*
 * What a session's launcher says about what it runs on while a card of its waits, the records it has open, and that
 * without a store nothing changes for the program.
 */

const LATER_MS = 5000;

test("the writer says what it runs on only while it has a card waiting", () => {
  const { store, writer } = sceneWith();
  const name = recordNameOf("self", ASKER, "now");

  saySelf(writer, AT_FABLE);
  expect(store.names()).toEqual([]);

  keepUnder(writer, intentWith(), { kind: "card", id: CARD });
  saySelf(writer, AT_FABLE);
  expect(store.names()).toContain(name);
  expect(storedIntent(store, name)).toMatchObject({
    asker: ASKER,
    askerModel: FABLE,
    askerEffort: "high",
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + SELF_TTL_MS,
  });
  saySelf(
    { ...writer, now: (): number => NOW_MS + LATER_MS },
    { model: OPUS, effort: undefined, canApply: true },
  );

  expect(storedIntent(store, name)).toMatchObject({
    askerModel: OPUS,
    askerEffort: "medium",
    madeAtMs: NOW_MS + LATER_MS,
  });
  keepUnder(writer, intentWith(), { kind: "card", id: OTHER_CARD });
  forget(writer, "card", CARD);
  saySelf(writer, AT_FABLE);
  expect(store.names()).toContain(name);
  forget(writer, "card", OTHER_CARD);
  saySelf(writer, AT_FABLE);
  expect(store.names()).toEqual([]);
});

test("a writer has open records while a card, what is addressed or a claim of its is left", () => {
  const { store, writer } = sceneWith();
  expect(hasOpenRecords(writer)).toBe(false);
  store.write(recordNameOf("notice", ASKER, "one"), "x");
  store.write(recordNameOf("started", ASKER, "first"), "x");
  const theirs = recordNameOf("self", OTHER_SESSION, "now");
  store.write(theirs, "theirs");
  store.write(recordNameOf("card", OTHER_SESSION, CARD), "theirs");
  saySelf(writer, AT_FABLE);
  expect(store.read(theirs)).toBe("theirs");
  expect(store.names()).not.toContain(recordNameOf("self", ASKER, "now"));
  store.write(recordNameOf("self", ASKER, "now"), "x");

  expect(hasOpenRecords(writer)).toBe(false);
  for (const kind of ["card", "addressed", "claim"] as const) {
    const name = recordNameOf(kind, ASKER, CHILD);
    store.write(name, "x");
    expect(hasOpenRecords(writer), kind).toBe(true);
    store.remove(name);
    expect(hasOpenRecords(writer), kind).toBe(false);
  }
});

test("without a store nothing is kept, taken or found", () => {
  const intent = intentWith();
  const writer = writerOver(undefined);
  withdraw(writer, "not stored");
  forget(writer, "card", CARD);
  saySelf(writer, AT_FABLE);
  expect({
    notice: leaveNotice(writer, intent),
    kept: keepUnder(writer, intent, { kind: "addressed", id: CHILD }),
    card: keepUnder(writer, intent, { kind: "card", id: CARD }),
    rivals: rivalCardsOf(writer, intent),
    taken: takeCard(writer, CARD),
    isOpen: hasOpenRecords(writer),
  }).toEqual({
    notice: undefined,
    kept: false,
    card: false,
    rivals: 0,
    taken: undefined,
    isOpen: false,
  });
});
