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
});

test("what the writer says it runs on is the model it runs on now, said again when it changes", () => {
  const { store, writer } = sceneWith();
  const name = recordNameOf("self", ASKER, "now");
  keepUnder(writer, intentWith(), { kind: "card", id: CARD });

  saySelf(writer, AT_FABLE);
  saySelf(
    { ...writer, now: (): number => NOW_MS + LATER_MS },
    { model: OPUS, effort: undefined, canApply: true },
  );

  expect(storedIntent(store, name)).toMatchObject({
    askerModel: OPUS,
    askerEffort: "medium",
    madeAtMs: NOW_MS + LATER_MS,
  });
});

test("what the writer said it runs on is taken back when its last card goes", () => {
  const { store, writer } = sceneWith();
  keepUnder(writer, intentWith(), { kind: "card", id: CARD });
  saySelf(writer, AT_FABLE);

  forget(writer, "card", CARD);
  saySelf(writer, AT_FABLE);

  expect(store.names()).toEqual([]);
});

test("the writer's word on what it runs on stays while any card of its is still waiting", () => {
  const { store, writer } = sceneWith();
  keepUnder(writer, intentWith(), { kind: "card", id: CARD });
  keepUnder(writer, intentWith(), { kind: "card", id: OTHER_CARD });
  saySelf(writer, AT_FABLE);

  forget(writer, "card", CARD);
  saySelf(writer, AT_FABLE);

  expect(store.names()).toContain(recordNameOf("self", ASKER, "now"));
});

test("another session's card keeps no word of this writer's, and its word leaves that session's alone", () => {
  const { store, writer } = sceneWith();
  const theirs = recordNameOf("self", OTHER_SESSION, "now");
  store.write(theirs, "theirs");
  store.write(recordNameOf("card", OTHER_SESSION, CARD), "theirs");

  saySelf(writer, AT_FABLE);

  expect(store.names()).toContain(theirs);
  expect(store.names()).not.toContain(recordNameOf("self", ASKER, "now"));
});

test("a writer has open records while a card, what is addressed or a claim of its is left", () => {
  const { store, writer } = sceneWith();
  expect(hasOpenRecords(writer)).toBe(false);

  for (const kind of ["card", "addressed", "claim"] as const) {
    const name = recordNameOf(kind, ASKER, CHILD);
    store.write(name, "x");
    expect(hasOpenRecords(writer)).toBe(true);
    store.remove(name);
    expect(hasOpenRecords(writer)).toBe(false);
  }
});

test("a notice, a mark, its own word or another session's records are no open records of the writer", () => {
  const { store, writer } = sceneWith();
  store.write(recordNameOf("notice", ASKER, NOTICE_ID), "x");
  store.write(recordNameOf("started", ASKER, "first"), "x");
  store.write(recordNameOf("self", ASKER, "now"), "x");
  store.write(recordNameOf("card", OTHER_SESSION, CARD), "x");

  expect(hasOpenRecords(writer)).toBe(false);
});

test("a writer with no store keeps nothing and says nothing: every answer is its fallback", () => {
  const errors: string[] = [];
  const writer = writerOver(undefined, errors);
  const intent = intentWith();

  expect(leaveNotice(writer, intent)).toBeUndefined();
  expect(keepUnder(writer, intent, { kind: "card", id: CARD })).toBe(false);
  expect(rivalCardsOf(writer, intent)).toBe(0);
  expect(takeCard(writer, CARD)).toBeUndefined();
  expect(hasOpenRecords(writer)).toBe(false);
  withdraw(writer, UNSTORED);
  forget(writer, "card", CARD);
  saySelf(writer, AT_FABLE);

  expect(errors).toEqual([]);
});

test("a store that fails gives every operation its fallback and is said each time, never thrown", () => {
  const errors: string[] = [];
  const writer = writerOver(createBrokenStore(), errors);
  const intent = intentWith();
  const answers = {
    notice: leaveNotice(writer, intent),
    kept: keepUnder(writer, intent, { kind: "addressed", id: CHILD }),
    rivals: rivalCardsOf(writer, intent),
    taken: takeCard(writer, CARD),
    isOpen: hasOpenRecords(writer),
  };

  expect(answers).toEqual({ notice: undefined, kept: false, rivals: 0, taken: undefined, isOpen: false });
  expect(errors).toHaveLength(Object.keys(answers).length);
});

test("a store that fails does not stop a notice from being withdrawn, a record forgotten or a word said", () => {
  const errors: string[] = [];
  const writer = writerOver(createBrokenStore(), errors);

  withdraw(writer, UNSTORED);
  expect(errors).toHaveLength(1);

  forget(writer, "card", CARD);
  expect(errors).toHaveLength(2);

  saySelf(writer, AT_FABLE);
  expect(errors.length).toBeGreaterThan(2);
  for (const line of errors) {
    expect(line).toContain("the start records could not be used");
    expect(line).toContain(BROKEN);
  }
});

test("a withdrawal of no notice does not touch a store that fails", () => {
  const errors: string[] = [];

  withdraw(writerOver(createBrokenStore(), errors), undefined);

  expect(errors).toEqual([]);
});
