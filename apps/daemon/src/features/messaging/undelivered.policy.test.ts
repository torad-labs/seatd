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
const RUN_STARTED_AT = 50_000;

function rowIn(state: DeliveryStateKind, recipientEpisode?: EpisodeId): StoredDelivery {
  return { ...deliveryFor(`m-${state}`, "builder-a", { state }), recipientEpisode };
}

const DELIVERY_TABLE: readonly (readonly [DeliveryStateKind, number, number])[] = [
  ["queued", 1, 0],
  ["actuating", 1, 0],
  ["actuated", 0, 1],
  ["confirmed", 0, 0],
  ["unverifiable", 0, 0],
  ["failed", 0, 0],
];

const TURN_TABLE: readonly (readonly [TurnInboxStage, number])[] = [
  ["waiting", 1],
  ["entering", 1],
  ["afterEnter", 1],
  ["returned", 1],
  ["entered", 0],
  ["final", 0],
];

describe("what has not reached a seat's run", () => {
  test("only unfinished outbox states count, and only actuated messages are unconfirmed", () => {
    for (const [state, queued, unconfirmed] of DELIVERY_TABLE) {
      expect(undeliveredOf({ deliveries: [rowIn(state)], turns: [], episode: RUN }), state).toEqual({
        queued,
        unconfirmed,
        turns: 0,
      });
    }
  });

  test("a message pinned to this run counts, and one pinned to another run does not", () => {
    const counts = undeliveredOf({
      deliveries: [rowIn("queued", RUN), rowIn("queued", episode(EARLIER_RUN))],
      turns: [],
      episode: RUN,
    });
    expect(counts.queued).toBe(1);
  });

  test("a message typed before the run started went to an earlier run and does not count; one typed since does", () => {
    const typedBefore = { ...rowIn("actuated"), messageId: "m-before", actuatedAt: RUN_STARTED_AT - 1 };
    const typedSince = { ...rowIn("actuated"), messageId: "m-since", actuatedAt: RUN_STARTED_AT };
    const pinnedBefore = { ...rowIn("actuated", RUN), messageId: "m-pinned", actuatedAt: RUN_STARTED_AT - 1 };
    const counts = undeliveredOf({
      deliveries: [typedBefore, typedSince, pinnedBefore, rowIn("queued")],
      turns: [],
      episode: RUN,
      runStartedAt: RUN_STARTED_AT,
    });
    expect(counts).toEqual({ queued: 1, unconfirmed: 2, turns: 0 });
  });
});

describe("what still blocks a Done", () => {
  test("beside the message whose work is in hand, any other typed one counts, and so does one in hand not typed yet", () => {
    const inHand = rowIn("actuated");
    const other = { ...rowIn("actuated"), messageId: "m-other" };
    const counts = undeliveredOf({
      deliveries: [inHand, other],
      turns: [],
      episode: RUN,
      isWorkInHand: (messageId: string): boolean => messageId === inHand.messageId,
    });
    expect(counts.unconfirmed).toBe(1);
    for (const state of ["queued", "actuating"] as const) {
      const waiting = rowIn(state);
      const left = undeliveredOf({
        deliveries: [waiting],
        turns: [],
        episode: RUN,
        isWorkInHand: (messageId: string): boolean => messageId === waiting.messageId,
      });
      expect(left, state).toEqual({ queued: 1, unconfirmed: 0, turns: 0 });
    }
  });

  test("only turns the seat has not taken count against the run", () => {
    for (const [stage, turns] of TURN_TABLE) {
      const turn = { ...messageFor("t1"), stage };
      expect(undeliveredOf({ deliveries: [], turns: [turn], episode: RUN }), stage).toEqual({
        queued: 0,
        unconfirmed: 0,
        turns,
      });
    }
  });
});
