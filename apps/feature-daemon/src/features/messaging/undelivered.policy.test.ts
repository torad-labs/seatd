import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { deliveryFor } from "./_delivery-contract-fixtures.ts";
import { messageFor } from "./_turn-inbox-contract-fixtures.ts";
import type { DeliveryStateKind, StoredDelivery } from "./delivery.types.ts";
import type { TurnInboxStage } from "./turn-inbox.types.ts";
import { undeliveredOf } from "./undelivered.policy.ts";

function isEpisodeId(value: number): value is EpisodeId {
  return Number.isInteger(value) && value > 0;
}

function episode(value: number): EpisodeId {
  if (!isEpisodeId(value)) {
    throw new Error(`not an episode id: ${value}`);
  }
  return value;
}

const THE_RUN = 7;
const EARLIER_RUN = 6;
const RUN = episode(THE_RUN);

type Counted = "queued" | "unconfirmed" | "turn" | "none";

function rowIn(state: DeliveryStateKind, recipientEpisode?: EpisodeId): StoredDelivery {
  return { ...deliveryFor(`m-${state}`, "builder-a", { state }), recipientEpisode };
}

const DELIVERY_TABLE: readonly (readonly [DeliveryStateKind, Counted])[] = [
  ["queued", "queued"],
  ["actuating", "queued"],
  ["actuated", "unconfirmed"],
  ["confirmed", "none"],
  ["unverifiable", "none"],
  ["failed", "none"],
];

function countedAs(counts: ReturnType<typeof undeliveredOf>): Counted {
  if (counts.queued > 0) {
    return "queued";
  }
  if (counts.unconfirmed > 0) {
    return "unconfirmed";
  }
  if (counts.turns > 0) {
    return "turn";
  }
  return "none";
}

const TURN_TABLE: readonly (readonly [TurnInboxStage, Counted])[] = [
  ["waiting", "turn"],
  ["entering", "turn"],
  ["afterEnter", "turn"],
  ["returned", "turn"],
  ["entered", "none"],
  ["final", "none"],
];

describe("what has not reached a seat's run", () => {
  test.each(DELIVERY_TABLE)("an outbox message %s counts as %s", (state, expected) => {
    expect(countedAs(undeliveredOf({ deliveries: [rowIn(state)], turns: [], episode: RUN }))).toBe(expected);
  });

  test("a message pinned to this run counts, and one pinned to another run does not", () => {
    const counts = undeliveredOf({
      deliveries: [rowIn("queued", RUN), rowIn("queued", episode(EARLIER_RUN))],
      turns: [],
      episode: RUN,
    });
    expect(counts.queued).toBe(1);
  });

  test.each(TURN_TABLE)("an inbox turn %s counts as %s", (stage, expected) => {
    const turn = { ...messageFor("t1"), stage };
    expect(countedAs(undeliveredOf({ deliveries: [], turns: [turn], episode: RUN }))).toBe(expected);
  });
});
