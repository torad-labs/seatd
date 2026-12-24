import { expect, test } from "bun:test";
import { createOpenCards, openCard } from "./acp-card-close.service.ts";
import type { PendingPermission } from "./acp-session-state.types.ts";

/*
 * The session's open cards are a read-only view: a card opens or closes only through this file, and no cast of the
 * view reaches the map behind it.
 */

const CARD: PendingPermission = {
  kind: "permission",
  callId: "call-1",
  isSubagents: false,
  inputKey: "key",
  toolUseId: "tool-1",
  placeKey: undefined,
};

test("open cards expose the same frozen read-only view even to forEach and borrowed Map methods", () => {
  const cards = createOpenCards();
  openCard({ pendingPermissions: cards }, "q-1", CARD);
  const seenByForEach: unknown[] = [];
  cards.forEach((_pending, _id, map) => {
    seenByForEach.push(map);
  });

  expect({
    size: cards.size,
    card: cards.get("q-1"),
    ids: [...cards.keys()],
    isFrozen: Object.isFrozen(cards),
    isForEachHandedTheView: seenByForEach.every((map) => map === cards),
  }).toEqual({ size: 1, card: CARD, ids: ["q-1"], isFrozen: true, isForEachHandedTheView: true });
  expect(seenByForEach).toHaveLength(1);

  expect(["set", "delete", "clear"].filter((name) => name in cards)).toEqual([]);
  expect(() => Map.prototype.set.call(cards, "q-2", CARD)).toThrow(TypeError);
  expect(() => Map.prototype.delete.call(cards, "q-1")).toThrow(TypeError);
  expect(() => Map.prototype.clear.call(cards)).toThrow(TypeError);
  expect([...cards.keys()]).toEqual(["q-1"]);
});
