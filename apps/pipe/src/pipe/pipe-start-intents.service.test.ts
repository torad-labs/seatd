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
test("a direct start records the writer's family and settings once until its notice is withdrawn", () => {
  const { store, writer } = sceneWith();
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
  const name = leaveNotice(writer, intent);
  expect(name).toBe(recordNameOf("notice", ASKER, NOTICE_ID));
  expect(store.names()).toEqual([name ?? ""]);
  expect(intentOf(store.read(name ?? "") ?? "")).toEqual(intent);

  // Desktop's answer addresses the same intent before its notice goes away.
  const addressed = recordNameOf("addressed", ASKER, CHILD);
  expect(keepUnder(writer, intent, { kind: "addressed", id: CHILD })).toBe(true);
  withdraw(writer, undefined);
  expect(store.names()).toContain(name ?? "");
  withdraw(writer, name);
  expect(store.names()).toEqual([addressed]);
  expect(storedIntent(store, addressed)).toEqual({ ...intent, expiresAtMs: NOW_MS + ADDRESSED_TTL_MS });
  keepUnder(writer, intentWith(), { kind: "card", id: CARD });
  forget(writer, "addressed", OTHER_SESSION);
  expect(store.names()).toContain(addressed);
  forget(writer, "addressed", CHILD);
  expect(store.names()).toEqual([recordNameOf("card", ASKER, CARD)]);
});

test("an intent says the effort the writer runs at from its own launch when Desktop has not changed it", () => {
  const { writer } = sceneWith();
  const noEffort: AskerNow = { model: FABLE, effort: undefined, canApply: false };

  const intent = intentFor(writer, startAskOf({ model: OPUS }), noEffort);

  expect(intent.askerEffort).toBe("medium");
  expect(intent.canApply).toBe(false);
});

test("forks and offers drop both settings; only the offer belongs to a card", () => {
  const { writer } = sceneWith();
  const settings = { model: OPUS, effort: "max" };
  for (const [args, isFromCard, title] of [
    [{ ...settings, context: "fork" }, false, undefined],
    [{ ...settings, initiation: "offer", title: TITLE }, true, TITLE],
  ] as const) {
    const intent = intentFor(writer, startAskOf(args), AT_FABLE);
    expect(intent, JSON.stringify(args)).toMatchObject({
      model: undefined,
      effort: undefined,
      title,
      isFromCard,
    });
  }
});

test("a proposal retains its settings for the life of its card", () => {
  const { store, writer } = sceneWith();
  const ask = startAskOf({ initiation: "own_initiative", model: NEON, effort: "low", title: TITLE });
  const intent = intentFor(writer, ask, AT_FABLE);

  expect(intent).toMatchObject({ model: NEON, effort: "low", isFromCard: true });
  expect(keepUnder(writer, intent, { kind: "card", id: CARD, lifeMs: THREE_DAYS_MS })).toBe(true);
  expect(storedIntent(store, recordNameOf("card", ASKER, CARD))).toEqual({
    ...intent,
    expiresAtMs: NOW_MS + THREE_DAYS_MS,
  });
});

test("only same-title family cards differing in model or effort count as rivals", () => {
  const { store, writer } = sceneWith();
  const asked = intentWith({ model: OPUS });
  keepUnder(writer, intentWith({ model: NEON, title: "Another task" }), { kind: "card", id: CARD });
  const outsider = intentWith({ model: NEON, asker: THIRD_SESSION, family: [THIRD_SESSION] });
  store.write(recordNameOf("card", THIRD_SESSION, OTHER_CARD), JSON.stringify(outsider));
  keepUnder(writer, intentWith({ model: NEON }), { kind: "addressed", id: CHILD });
  leaveNotice(writer, intentWith({ model: NEON }));

  expect(rivalCardsOf(writer, asked)).toBe(0);
  const sibling = intentWith({
    model: NEON,
    asker: OTHER_SESSION,
    family: [OTHER_SESSION, ASKER],
    title: `  ${TITLE}\n`,
  });
  store.write(recordNameOf("card", OTHER_SESSION, CARD), JSON.stringify(sibling));

  expect(rivalCardsOf(writer, asked)).toBe(1);
  // Add an effort rival and then an exact duplicate. Counting never consumes a record.
  keepUnder(writer, intentWith({ model: OPUS, effort: "high" }), { kind: "card", id: OTHER_CARD });
  const before = store.names();
  expect(rivalCardsOf(writer, asked)).toBe(2);
  expect(store.names()).toEqual(before);
  keepUnder(writer, asked, { kind: "card", id: "task_3" });
  expect(rivalCardsOf(writer, asked)).toBe(2);
});

test("only a complete card is taken, and only by its first reader", () => {
  const { store, writer } = sceneWith();
  const name = recordNameOf("card", ASKER, CARD);
  store.write(name, "not json");
  expect(takeCard(writer, OTHER_CARD)).toBeUndefined();
  expect(takeCard(writer, CARD)).toBeUndefined();
  expect(store.names()).toEqual([name]);
  const intent = intentWith();
  keepUnder(writer, intent, { kind: "card", id: CARD });
  const first = takeCard(writer, CARD);
  expect(first).toEqual({ ...intent, expiresAtMs: NOW_MS + ADDRESSED_TTL_MS });
  expect(first?.model).toBe(OPUS);
  expect(first?.isFromCard).toBe(false);
  expect(takeCard(writerOver(store, []), CARD)).toBeUndefined();
  expect(store.names()).toEqual([]);
});
