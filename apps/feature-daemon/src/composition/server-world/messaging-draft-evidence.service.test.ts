import { expect, test } from "bun:test";
import {
  DRAFT_IN_INPUT,
  DRAFT_WAIT_WINDOW_MS,
  UNSTYLED_INPUT_BOX,
} from "#features/messaging/delivery.policy.ts";
import type { MemoryLogLine } from "#kernel/logger.memory.ts";
import { builderA } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld, type MessagingWorld, settle } from "./_messaging-world.ts";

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

async function pumpToRefusal(
  world: MessagingWorld,
  { isUnreadable, isDuringSubmit }: { isUnreadable: boolean; isDuringSubmit: boolean },
): Promise<void> {
  if (isUnreadable && isDuringSubmit) {
    // Lose the cell read only once the closed loop is waiting for the box to clear.
    const pumping = world.pump();
    await settle();
    world.features.engines.failCellReads({ count: 1, after: 1 });
    world.clock.advance(SUBMIT_WAIT_MS);
    await pumping;
    return;
  }
  if (isUnreadable) {
    world.features.engines.failCellReads({ count: 1, after: 1 });
  }
  await world.pumpThrough();
}

const STYLE_EVIDENCE = [
  [false, UNSTYLED_INPUT_BOX],
  [true, DRAFT_IN_INPUT],
  [null, DRAFT_IN_INPUT],
] as const;

test("draft refusal at the deadline or mid-submit records style evidence, never the operator's words", async () => {
  for (const moment of ["already present", "during submit"]) {
    for (const [hasScreenStyles, reason] of STYLE_EVIDENCE) {
      const label = `${moment}, styles: ${hasScreenStyles}`;
      const world = await createMessagingWorld(["builder-a"]);
      const hold = (): void => world.terminal("builder-a").holdDraft(DRAFT);
      if (hasScreenStyles) {
        world.features.engines.styleAlternateCells();
      }
      if (moment === "already present") {
        hold();
      }
      const { messageId } = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
      if (moment === "already present") {
        await world.pumpThrough();
        world.clock.advance(DRAFT_WAIT_WINDOW_MS);
      } else {
        world.transcripts.beforeNextRead(hold);
      }
      await pumpToRefusal(world, {
        isUnreadable: hasScreenStyles === null,
        isDuringSubmit: moment === "during submit",
      });
      expect(world.pasted, label).toEqual([]);
      expect(world.typed("builder-a"), label).toBe("");
      expect(world.outbox.get(messageId), label).toMatchObject({ state: "failed", failureReason: reason });
      const log = world.features.logger.lines();
      expect(
        log.filter((line) => line.level === "warn"),
        label,
      ).toEqual(expectedRefusalLines({ messageId, hasScreenStyles }));
      expect(JSON.stringify(log), label).not.toContain(DRAFT);
    }
  }
});
