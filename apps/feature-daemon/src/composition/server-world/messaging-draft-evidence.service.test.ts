import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MAX_CLAIM_KEYS,
  DRAFT_IN_INPUT,
  DRAFT_WAIT_WINDOW_MS,
  UNSTYLED_INPUT_BOX,
} from "#features/messaging/delivery.policy.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import { createMessagingService } from "#features/messaging/messaging.service.ts";
import { createTranscriptEdgeMemory } from "#features/messaging/messaging-edges.memory.ts";
import { createMemoryLogger, type MemoryLogLine } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { ok } from "#kernel/result.ts";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import { createCountingIds } from "./_messaging-ids.ts";
import { builderA } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld } from "./_messaging-world.ts";

const DRAFT = "a draft the operator left";

function expectedRefusalLines(expected: {
  readonly messageId: string;
  readonly hasScreenStyles: boolean | null;
}): MemoryLogLine[] {
  return [
    {
      level: "warn",
      message: "delivery refused because the seat's input held text",
      fields: {
        messageId: expected.messageId,
        seat: builderA,
        inputKind: "box",
        hasScreenStyles: expected.hasScreenStyles,
        failureKind: "draft-in-input",
      },
    },
  ];
}

describe("evidence recorded when a draft or unstyled input refuses delivery", () => {
  test("unstyled screen reports no styles and records hasScreenStyles false without screen text", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").holdDraft(DRAFT);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    await world.pumpThrough();
    world.clock.advance(DRAFT_WAIT_WINDOW_MS);
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe(UNSTYLED_INPUT_BOX);
    expect(world.features.logger.lines().filter((line) => line.level === "warn")).toEqual(
      expectedRefusalLines({ messageId: sent.messageId, hasScreenStyles: false }),
    );
    expect(JSON.stringify(world.features.logger.lines())).not.toContain(DRAFT);
  });

  test("styled screen reports a draft and records hasScreenStyles true without screen text", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.features.engines.styleAlternateCells();
    world.terminal("builder-a").holdDraft(DRAFT);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    await world.pumpThrough();
    world.clock.advance(DRAFT_WAIT_WINDOW_MS);
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe(DRAFT_IN_INPUT);
    expect(world.features.logger.lines().filter((line) => line.level === "warn")).toEqual(
      expectedRefusalLines({ messageId: sent.messageId, hasScreenStyles: true }),
    );
    expect(JSON.stringify(world.features.logger.lines())).not.toContain(DRAFT);
  });
});

describe("evidence recorded when the closed loop returns inputNotEmpty", () => {
  test("maps false, true, and unreadable cells to unstyled, draft, and null evidence", async () => {
    const cases = [
      { hasScreenStyles: false, expectedReason: UNSTYLED_INPUT_BOX, expectedLogged: false },
      { hasScreenStyles: true, expectedReason: DRAFT_IN_INPUT, expectedLogged: true },
      { hasScreenStyles: undefined, expectedReason: DRAFT_IN_INPUT, expectedLogged: null },
    ] as const;
    for (const entry of cases) {
      const logger = createMemoryLogger();
      const repository = createDeliveryRepositoryMemory();
      const messaging = createMessagingService({
        repository,
        ids: createCountingIds(),
        clock: createManualClock({ startMs: 1000 }),
        logger,
        submit: {
          submit: () =>
            Promise.resolve(ok({ outcome: { kind: "inputNotEmpty", attempts: 0 }, screenHash: 1 })),
          isShellSeat: () => false,
          inputKind: () => "box",
          screenHasStyles: () => entry.hasScreenStyles,
        },
        transcripts: createTranscriptEdgeMemory(),
        seatInput: createSeatInputGate(),
        maxClaimKeys: DEFAULT_MAX_CLAIM_KEYS,
      });
      const sent = accepted(messaging, { recipient: "builder-a", text: "hello" });
      await messaging.pump();
      expect(repository.get(sent.messageId)?.failureReason).toBe(entry.expectedReason);
      expect(logger.lines()).toEqual(
        expectedRefusalLines({ messageId: sent.messageId, hasScreenStyles: entry.expectedLogged }),
      );
    }
  });
});
