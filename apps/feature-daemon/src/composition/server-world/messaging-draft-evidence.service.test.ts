import { expect, test } from "bun:test";
import { builderA } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld, settle } from "./_messaging-world.ts";

const DRAFT = "a draft the operator left";
const SUBMIT_WAIT_MS = 2000;

const MOMENTS = [
  ["already present", false],
  ["already present", true],
  ["during submit", false],
  ["during submit", true],
  ["during submit", null],
] as const;

test("a draft a message waits on is logged once with its style evidence, never the operator's words", async () => {
  for (const [moment, hasScreenStyles] of MOMENTS) {
    const label = `${moment}, styles: ${hasScreenStyles}`;
    const world = await createMessagingWorld(["builder-a"]);
    const { engines, logger } = world.features;
    const hold = (): void => world.terminal("builder-a").holdDraft(DRAFT);
    if (hasScreenStyles === true) {
      engines.styleAlternateCells();
    }
    const { messageId } = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    if (moment === "already present") {
      hold();
    } else {
      world.transcripts.beforeNextRead(hold);
    }
    const pumping = world.pump();
    await settle();
    if (hasScreenStyles === null) {
      // Lose the cell read only once the closed loop is waiting for the box to clear.
      engines.failCellReads({ count: 1, after: 1 });
    }
    world.clock.advance(SUBMIT_WAIT_MS);
    await pumping;
    await world.pumpThrough();
    expect(world.pasted, label).toEqual([]);
    expect(world.typed("builder-a"), label).toBe("");
    expect(world.outbox.get(messageId)?.state, label).toBe("queued");
    const lines = logger.lines().filter((line) => line.message.includes("text in its seat's input"));
    expect(lines, label).toEqual([
      {
        level: "info",
        message: "a message waits for the text in its seat's input to go",
        fields: { messageId, seat: builderA, waitsFor: "draft-in-input", hasScreenStyles },
      },
    ]);
    expect(JSON.stringify(logger.lines()), label).not.toContain(DRAFT);
  }
});
