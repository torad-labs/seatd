import { describe, expect, test } from "bun:test";
import {
  DRAFT_IN_INPUT,
  DRAFT_WAIT_WINDOW_MS,
  UNSTYLED_INPUT_BOX,
} from "#features/messaging/delivery.policy.ts";
import type { MemoryLogLine } from "#kernel/logger.memory.ts";
import { builderA } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld, settle } from "./_messaging-world.ts";

const DRAFT = "a draft the operator left";
const SUBMIT_WAIT_MS = 2000;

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

  test("throwing cell read still refuses after the draft wait and logs hasScreenStyles null", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").holdDraft(DRAFT);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    await world.pumpThrough();
    world.clock.advance(DRAFT_WAIT_WINDOW_MS);
    // holdsDraft reads cells once to confirm the box holds a draft; the next read is screenHasStyles.
    world.features.engines.failCellReads({ count: 1, after: 1 });
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe(DRAFT_IN_INPUT);
    expect(world.features.logger.lines().filter((line) => line.level === "warn")).toEqual(
      expectedRefusalLines({ messageId: sent.messageId, hasScreenStyles: null }),
    );
    expect(JSON.stringify(world.features.logger.lines())).not.toContain(DRAFT);
  });
});

describe("evidence recorded when the closed loop returns inputNotEmpty", () => {
  test("unstyled screen reports no styles and pastes nothing through the real closed loop", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    world.transcripts.beforeNextRead(() => {
      world.terminal("builder-a").holdDraft(DRAFT);
    });
    await world.pumpThrough();
    expect(world.pasted).toEqual([]);
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe(UNSTYLED_INPUT_BOX);
    expect(world.features.logger.lines().filter((line) => line.level === "warn")).toEqual(
      expectedRefusalLines({ messageId: sent.messageId, hasScreenStyles: false }),
    );
    expect(JSON.stringify(world.features.logger.lines())).not.toContain(DRAFT);
  });

  test("styled screen reports a draft and pastes nothing through the real closed loop", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.features.engines.styleAlternateCells();
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    world.transcripts.beforeNextRead(() => {
      world.terminal("builder-a").holdDraft(DRAFT);
    });
    await world.pumpThrough();
    expect(world.pasted).toEqual([]);
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe(DRAFT_IN_INPUT);
    expect(world.features.logger.lines().filter((line) => line.level === "warn")).toEqual(
      expectedRefusalLines({ messageId: sent.messageId, hasScreenStyles: true }),
    );
    expect(JSON.stringify(world.features.logger.lines())).not.toContain(DRAFT);
  });

  test("throwing cell read still refuses inputNotEmpty and logs hasScreenStyles null", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    world.transcripts.beforeNextRead(() => {
      world.terminal("builder-a").holdDraft(DRAFT);
    });
    const pumping = world.pump();
    await settle();
    // Jumping past the submit wait triggers one deadline cell read; the next read is screenHasStyles.
    world.features.engines.failCellReads({ count: 1, after: 1 });
    world.clock.advance(SUBMIT_WAIT_MS);
    await pumping;
    expect(world.pasted).toEqual([]);
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe(DRAFT_IN_INPUT);
    expect(world.features.logger.lines().filter((line) => line.level === "warn")).toEqual(
      expectedRefusalLines({ messageId: sent.messageId, hasScreenStyles: null }),
    );
    expect(JSON.stringify(world.features.logger.lines())).not.toContain(DRAFT);
  });
});
