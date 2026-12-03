import { expect, test } from "bun:test";
import {
  AT_FABLE,
  CARD,
  intentWith,
  NOTICE_ID,
  OTHER_CARD,
  OTHER_SESSION,
  sceneWith,
  storedIntent,
  THIRD_SESSION,
  writerOver,
} from "./_pipe-start-intents-scene.ts";
import { ASKER, CHILD, FABLE, NEON, NOW_MS, OPUS, TITLE } from "./_pipe-start-scene.ts";
import { startAskOf } from "./pipe-start-call.policy.ts";
import { ADDRESSED_TTL_MS, intentOf, NOTICE_TTL_MS, recordNameOf } from "./pipe-start-intent.policy.ts";
import {
  type AskerNow,
  forget,
  intentFor,
  keepUnder,
  leaveNotice,
  rivalCardsOf,
  takeCard,
  withdraw,
} from "./pipe-start-intents.service.ts";

/*
 * What a session's launcher writes about the calls and proposals it makes (32-pipe-seats.md section 2.1): what a
 * call or proposal asks, the notice of a call Desktop has not answered, and what is kept under a session or a card.
 */

const THREE_DAYS_MS = 259_200_000;

test("a direct call's intent asks the model and effort the call named, from the writer's own session and family", () => {
  const { writer } = sceneWith();
  const intent = intentFor(writer, startAskOf({ title: TITLE, model: OPUS, effort: "max" }), AT_FABLE);

  expect(intent).toEqual({
    asker: ASKER,
    family: [ASKER, OTHER_SESSION],
    askerModel: FABLE,
    askerEffort: "high",
    canApply: true,
    title: TITLE,
    model: OPUS,
    effort: "max",
    isFromCard: false,
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + NOTICE_TTL_MS,
  });
});

test("an intent says the effort the writer runs at from its own launch when Desktop has not changed it", () => {
  const { writer } = sceneWith();
  const noEffort: AskerNow = { model: FABLE, effort: undefined, canApply: false };

  const intent = intentFor(writer, startAskOf({ model: OPUS }), noEffort);

  expect(intent.askerEffort).toBe("medium");
  expect(intent.canApply).toBe(false);
});

test("a fork asks nothing, for Desktop starts it on the caller's own model", () => {
  const { writer } = sceneWith();
  const intent = intentFor(writer, startAskOf({ context: "fork", model: OPUS, effort: "max" }), AT_FABLE);

  expect(intent.model).toBeUndefined();
  expect(intent.effort).toBeUndefined();
  expect(intent.isFromCard).toBe(false);
});

test("an offer asks nothing, for the model is the user's to pick on its card, and its session is from a card", () => {
  const { writer } = sceneWith();
  const ask = startAskOf({ initiation: "offer", model: OPUS, effort: "max", title: TITLE });
  const intent = intentFor(writer, ask, AT_FABLE);

  expect(intent.model).toBeUndefined();
  expect(intent.effort).toBeUndefined();
  expect(intent.isFromCard).toBe(true);
  expect(intent.title).toBe(TITLE);
});

test("a proposal's intent asks what the proposal named and is from a card", () => {
  const { writer } = sceneWith();
  const ask = startAskOf({ initiation: "own_initiative", model: NEON, effort: "low", title: TITLE });
  const intent = intentFor(writer, ask, AT_FABLE);

  expect(intent).toMatchObject({ model: NEON, effort: "low", isFromCard: true });
});

test("a notice is left under a name of its own and holds the intent whole", () => {
  const { store, writer } = sceneWith();
  const intent = intentWith();

  const name = leaveNotice(writer, intent);

  expect(name).toBe(recordNameOf("notice", ASKER, NOTICE_ID));
  expect(store.names()).toEqual([name ?? ""]);
  expect(storedIntent(store, name ?? "")).toEqual(intent);
});

test("a notice withdrawn is gone, and withdrawing no notice changes nothing", () => {
  const { store, writer } = sceneWith();
  const name = leaveNotice(writer, intentWith());
  const kept = recordNameOf("card", ASKER, CARD);
  store.write(kept, "x");

  withdraw(writer, undefined);
  expect(store.names()).toContain(name ?? "");

  withdraw(writer, name);
  expect(store.names()).toEqual([kept]);
});

test("what is kept under a session is addressed to it and stands as long as only its first launch can take it", () => {
  const { store, writer } = sceneWith();
  const intent = intentWith();

  const isKept = keepUnder(writer, intent, { kind: "addressed", id: CHILD });

  const name = recordNameOf("addressed", ASKER, CHILD);
  expect(isKept).toBe(true);
  expect(store.names()).toEqual([name]);
  expect(storedIntent(store, name)).toEqual({ ...intent, expiresAtMs: NOW_MS + ADDRESSED_TTL_MS });
});

test("what is kept under a card stands for the life the card was given", () => {
  const { store, writer } = sceneWith();

  expect(keepUnder(writer, intentWith(), { kind: "card", id: CARD, lifeMs: THREE_DAYS_MS })).toBe(true);

  expect(storedIntent(store, recordNameOf("card", ASKER, CARD))?.expiresAtMs).toBe(NOW_MS + THREE_DAYS_MS);
});

test("two cards of one title that ask for something else are each other's rivals, and a card that asks the same is not", () => {
  const { store, writer } = sceneWith();
  keepUnder(writer, intentWith({ model: NEON }), { kind: "card", id: CARD });
  keepUnder(writer, intentWith({ model: OPUS, effort: "high" }), { kind: "card", id: OTHER_CARD });
  const asked = intentWith({ model: OPUS, effort: "low" });

  expect(rivalCardsOf(writer, asked)).toBe(2);
  expect(store.names()).toHaveLength(2);

  keepUnder(writer, asked, { kind: "card", id: "task_3" });
  expect(rivalCardsOf(writer, asked)).toBe(2);
});

test("a card is no rival when its title, its family or its kind is another", () => {
  const { store, writer } = sceneWith();
  const asked = intentWith({ model: OPUS });
  keepUnder(writer, intentWith({ model: NEON, title: "Another task" }), { kind: "card", id: CARD });
  const outsider = intentWith({ model: NEON, asker: THIRD_SESSION, family: [THIRD_SESSION] });
  store.write(recordNameOf("card", THIRD_SESSION, OTHER_CARD), JSON.stringify(outsider));
  keepUnder(writer, intentWith({ model: NEON }), { kind: "addressed", id: CHILD });
  leaveNotice(writer, intentWith({ model: NEON }));

  expect(rivalCardsOf(writer, asked)).toBe(0);
});

test("a card of the family another session of it left is a rival, and two titles Desktop names alike are one title", () => {
  const { store, writer } = sceneWith();
  const sibling = intentWith({
    model: NEON,
    asker: OTHER_SESSION,
    family: [OTHER_SESSION, ASKER],
    title: `  ${TITLE}\n`,
  });
  store.write(recordNameOf("card", OTHER_SESSION, CARD), JSON.stringify(sibling));

  expect(rivalCardsOf(writer, intentWith({ model: OPUS }))).toBe(1);
});

test("a card that is taken gives what it asked and is removed, so only one taker ever has it", () => {
  const { store, writer } = sceneWith();
  const intent = intentWith();
  keepUnder(writer, intent, { kind: "card", id: CARD });
  const other = writerOver(store, []);

  const first = takeCard(writer, CARD);
  const second = takeCard(other, CARD);

  expect(first?.model).toBe(OPUS);
  expect(first?.isFromCard).toBe(false);
  expect(second).toBeUndefined();
  expect(store.names()).toEqual([]);
});

test("a card nothing was kept for, or whose record is no intent, is taken by no one", () => {
  const { store, writer } = sceneWith();
  const name = recordNameOf("card", ASKER, CARD);
  store.write(name, "not json");

  expect(takeCard(writer, OTHER_CARD)).toBeUndefined();
  expect(takeCard(writer, CARD)).toBeUndefined();
});

test("a record forgotten is removed, and forgetting what is not there changes nothing", () => {
  const { store, writer } = sceneWith();
  keepUnder(writer, intentWith(), { kind: "addressed", id: CHILD });
  keepUnder(writer, intentWith(), { kind: "card", id: CARD });

  forget(writer, "addressed", CHILD);
  forget(writer, "addressed", OTHER_SESSION);

  expect(store.names()).toEqual([recordNameOf("card", ASKER, CARD)]);
});

test("a notice names its writer once in the family it holds, as the intent it was made from did", () => {
  const { store, writer } = sceneWith();
  const intent = intentWith();

  const name = leaveNotice(writer, intent);

  expect(intentOf(store.read(name ?? "") ?? "")?.family).toEqual(intent.family);
});
