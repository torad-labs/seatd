import { expect, test } from "bun:test";
import type { MessageChannelOutcome } from "#features/messaging/message-channel.port.ts";
import { world } from "./_messaging-channel-world.ts";

/*
 * A pipe seat whose launcher hands a message back (`seat-pipe-input.service.ts`) runs on and takes it once what it
 * waits for is through, as a /clear typed before it waits on the running turn. The message is held for another
 * attempt, in order, for as long as the seat keeps handing it back, however long the turn runs: a message a sender
 * fired and forgot, as a worker's report to its lead, is then not lost to the hold window a refusal gets.
 */

/** Longer than the hold window a plain refusal gets, so each round would have given the message up. */
const PAST_THE_WINDOW_MS = 20_001;
const ROUNDS = 3;

test("a message its recipient keeps handing back, its session clearing, is held in order past the retry window and goes once taken", async () => {
  const options: { outcome?: MessageChannelOutcome | undefined; maxOutstanding: number } = {
    outcome: {
      kind: "refused",
      reason: "a /clear typed in the session runs first",
      retryable: true,
      isHandedBack: true,
    },
    maxOutstanding: 1,
  };
  const rig = world(options);
  const first = rig.send("a worker's report, sent while its lead clears");
  const second = rig.send("a later note that must not overtake it");
  await rig.messaging.pump();
  for (let round = 0; round < ROUNDS; round += 1) {
    rig.advance(PAST_THE_WINDOW_MS);
    await rig.messaging.pump();
  }
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("actuating");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("queued");
  options.outcome = undefined;
  await rig.messaging.pump();
  await rig.messaging.pump();
  expect(rig.messaging.deliveryStatus(first)?.state).toBe("confirmed");
  expect(rig.messaging.deliveryStatus(second)?.state).toBe("confirmed");
  expect(rig.terminal.turns).toEqual([]);
});
