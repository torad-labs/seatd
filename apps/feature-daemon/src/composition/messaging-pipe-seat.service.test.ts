import { expect, test } from "bun:test";
import { enqueue, world } from "./_messaging-channel-world.ts";

test("a pipe seat takes a message through its program's inbox, and refuses a verbatim turn when its program takes none from seatd", async () => {
  const rig = world({ isPipe: true });
  const message = rig.send("a message for a session Desktop drives");
  const turn = enqueue(rig.messaging, { recipient: rig.seat, text: "his own words", verbatim: true });
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual(["host: a message for a session Desktop drives"]);
  expect(rig.messaging.deliveryStatus(message)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(turn)?.state).toBe("failed");
  expect(rig.repository.get(turn)?.failureReason).toBe(
    "pipe seat: its input belongs to the program that started it",
  );
  expect(rig.terminal.turns).toEqual([]);
});

test("a message to a pipe seat that is not a person's own turn goes to its inbox even when no inbox is named, and is never typed", async () => {
  const rig = world({ isPipe: true, hasChannel: false });
  rig.send("a peer's note");
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual(["host: a peer's note"]);
  expect(rig.terminal.turns).toEqual([]);
});
