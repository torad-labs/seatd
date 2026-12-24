import { expect, test } from "bun:test";
import { BROKEN, createBrokenStore } from "./_pipe-start-broken-store.ts";
import {
  AT_FABLE,
  CARD,
  intentWith,
  NOTICE_ID,
  OTHER_CARD,
  OTHER_SESSION,
  sceneWith,
  storedIntent,
  UNSTORED,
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
 * a store that fails is said and changes nothing for the program (32-pipe-seats.md section 2.1).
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
  store.write(recordNameOf("notice", ASKER, NOTICE_ID), "x");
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
test("absent and broken stores give the same fallback; only attempted use of a broken store reports errors", () => {
  const intent = intentWith();
  for (const [what, store, errorsPerFailure] of [
    ["absent", undefined, 0],
    ["broken", createBrokenStore(), 1],
  ] as const) {
    const errors: string[] = [];
    const writer = writerOver(store, errors);
    withdraw(writer, undefined);
    expect(errors, what).toEqual([]);
    const answers = {
      notice: leaveNotice(writer, intent),
      kept: keepUnder(writer, intent, { kind: "addressed", id: CHILD }),
      card: keepUnder(writer, intent, { kind: "card", id: CARD }),
      rivals: rivalCardsOf(writer, intent),
      taken: takeCard(writer, CARD),
      isOpen: hasOpenRecords(writer),
    };
    expect(answers, what).toEqual({
      notice: undefined,
      kept: false,
      card: false,
      rivals: 0,
      taken: undefined,
      isOpen: false,
    });
    const attempts = Object.keys(answers).length;
    expect(errors, what).toHaveLength(attempts * errorsPerFailure);
    withdraw(writer, UNSTORED);
    expect(errors, what).toHaveLength((attempts + 1) * errorsPerFailure);
    forget(writer, "card", CARD);
    const beforeSelf = (attempts + 2) * errorsPerFailure;
    expect(errors, what).toHaveLength(beforeSelf);
    saySelf(writer, AT_FABLE);
    expect(errors.length > beforeSelf, what).toBe(store !== undefined);
    for (const line of errors) {
      expect(line).toContain("the start records could not be used");
      expect(line).toContain(BROKEN);
    }
  }
});
