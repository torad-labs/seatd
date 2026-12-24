import { expect, test } from "bun:test";
import { enqueue, world } from "./_messaging-channel-world.ts";

test("a pipe seat routes peers through its inbox even if the profile drops it, never through terminal input", async () => {
  const options = { isPipe: true, hasChannel: true };
  const rig = world(options);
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
  options.hasChannel = false;
  rig.send("a peer's note");
  await rig.messaging.pump();
  expect(rig.channelMessages).toEqual([
    "host: a message for a session Desktop drives",
    "host: a peer's note",
  ]);
  expect(rig.terminal.turns).toEqual([]);
});
