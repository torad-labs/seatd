import { describe, expect, test } from "bun:test";
import { PASTE_CONFIRM_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import type { DeliveryStateKind, SendReceipt } from "#features/messaging/delivery.types.ts";
import { builderA, type DurabilityDaemons } from "./_durability-world.ts";
import { accepted, type MessagingWorld } from "./_messaging-world.ts";

/** The "continue" messages confirmed in the first session's file before the one the tests look at. */
const EARLIER_CONTINUES = 3;
const CONFIRMED: DeliveryStateKind = "confirmed";
const EARLIER_CONFIRMED: (DeliveryStateKind | undefined)[] = Array.from(
  { length: EARLIER_CONTINUES },
  () => CONFIRMED,
);

/** What the first session left behind: the states of the earlier "continue" messages, and the fourth, sent last. */
interface FourthContinue {
  readonly world: MessagingWorld;
  readonly fourth: SendReceipt;
  /** The state each earlier "continue" was in once its turn was in the first session's file. */
  readonly earlierStates: (DeliveryStateKind | undefined)[];
  /** How many "host: continue" turns the first session's file held when the fourth was sent. */
  readonly priorMatches: number | undefined;
}

/** Three earlier "continue" messages confirmed in the first session's file; the fourth is then sent. */
async function sendFourthContinue(daemons: DurabilityDaemons): Promise<FourthContinue> {
  const world = await daemons.boot();
  const earlierStates: (DeliveryStateKind | undefined)[] = [];
  for (let round = 0; round < EARLIER_CONTINUES; round += 1) {
    world.clock.advance(1);
    const earlier = accepted(world.messaging, { recipient: "builder-a", text: "continue" });
    await world.pump();
    world.transcripts.append(builderA, "host: continue");
    await world.pump();
    earlierStates.push(world.messaging.deliveryStatus(earlier.messageId)?.state);
  }
  world.clock.advance(1);
  const fourth = accepted(world.messaging, { recipient: "builder-a", text: "continue" });
  const priorMatches = world.outbox.get(fourth.messageId)?.priorMatches;
  await world.pump();
  return { world, fourth, earlierStates, priorMatches };
}

function describeMessagingWithoutAttribution(daemons: DurabilityDaemons): void {
  describe("messaging to a seat no transcript is attributed to at the send", () => {
    test("an older identical turn in a file found only after the send does not confirm the message, across a restart too", async () => {
      const world = await daemons.boot();
      world.transcripts.append(builderA, "host: ping");
      world.transcripts.hideTranscript(builderA);
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      expect(world.outbox.get(sent.messageId)?.baselineBytes).toBeUndefined();

      await world.pump();
      expect(world.outbox.get(sent.messageId)?.lastCheck).toBe("transcript-missing");

      world.transcripts.revealTranscript(builderA);
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
      expect(world.outbox.get(sent.messageId)?.lastCheck).toBe("no-new-match");
      expect(world.outbox.get(sent.messageId)?.priorMatches).toBe(1);

      const restarted = await world.restart();
      await restarted.pump();
      expect(restarted.outbox.get(sent.messageId)?.state).toBe("actuated");

      restarted.transcripts.append(builderA, "host: ping");
      await restarted.pump();
      expect(restarted.outbox.get(sent.messageId)?.state).toBe("confirmed");
    });

    test("a paste that landed before its file was found ends unverifiable with its reason, never confirmed by the older turn", async () => {
      const world = await daemons.boot();
      world.transcripts.append(builderA, "host: ping");
      world.transcripts.hideTranscript(builderA);
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      await world.pump();

      world.transcripts.append(builderA, "host: ping");
      world.transcripts.revealTranscript(builderA);
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");

      world.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.state).toBe("unverifiable");
      expect(world.outbox.get(sent.messageId)?.lastCheck).toBe("no-new-match");
    });
  });
}

function describeMessagingAfterNewSession(daemons: DurabilityDaemons): void {
  describe("messaging after the seat's agent starts a new session", () => {
    test("a message that lands in the new session's file is counted against that file, not the old one", async () => {
      const { world, fourth, earlierStates, priorMatches } = await sendFourthContinue(daemons);
      expect(earlierStates).toEqual(EARLIER_CONFIRMED);
      expect(priorMatches).toBe(EARLIER_CONTINUES);
      world.transcripts.startNewSession(builderA);
      world.transcripts.append(builderA, "host: continue");
      await world.pump();
      expect(world.messaging.deliveryStatus(fourth.messageId)?.state).toBe("confirmed");
    });

    test("and the same holds for a daemon that restarted between the send and the new session", async () => {
      const { world, fourth, earlierStates, priorMatches } = await sendFourthContinue(daemons);
      expect(earlierStates).toEqual(EARLIER_CONFIRMED);
      expect(priorMatches).toBe(EARLIER_CONTINUES);
      world.transcripts.startNewSession(builderA);
      world.transcripts.append(builderA, "host: continue");
      const restarted = await world.restart();
      await restarted.pump();
      expect(restarted.messaging.deliveryStatus(fourth.messageId)?.state).toBe("confirmed");
    });

    test("a session started between the send and the paste is the baseline's file, so a paste early in it confirms", async () => {
      const world = await daemons.boot();
      world.transcripts.append(builderA, "host: an earlier turn in the first session");
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "continue" });

      world.transcripts.startNewSession(builderA);
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.baselineBytes).toBe(0);

      world.transcripts.append(builderA, "host: continue");
      world.transcripts.append(
        builderA,
        "host: a later turn that takes the new file past the old one's size",
      );
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
    });
  });
}

function describeMessagingAfterNewSessionRestart(daemons: DurabilityDaemons): void {
  describe("messaging after a new session, across restarts and old copies", () => {
    test("and the daemon that pastes it into the new session can restart before the transcript is read", async () => {
      const first = await daemons.boot();
      first.transcripts.append(builderA, "host: an earlier turn in the first session");
      const sent = accepted(first.messaging, { recipient: "builder-a", text: "continue" });

      first.transcripts.startNewSession(builderA);
      const second = await first.restart();
      await second.pump();
      second.transcripts.append(builderA, "host: continue");
      second.transcripts.append(
        builderA,
        "host: a later turn that takes the new file past the old one's size",
      );
      const third = await second.restart();
      await third.pump();
      expect(third.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
    });

    test("the old session's copies do not confirm it when the new session has none", async () => {
      const { world, fourth, earlierStates, priorMatches } = await sendFourthContinue(daemons);
      expect(earlierStates).toEqual(EARLIER_CONFIRMED);
      expect(priorMatches).toBe(EARLIER_CONTINUES);
      world.transcripts.startNewSession(builderA);
      world.transcripts.append(builderA, "host: something else");
      await world.pump();
      expect(world.messaging.deliveryStatus(fourth.messageId)?.state).toBe("actuated");
    });
  });
}

/** What a seat with no transcript at the send and a seat whose agent starts a new session must show over any outbox. */
export function defineSessionContract(daemons: DurabilityDaemons): void {
  describeMessagingWithoutAttribution(daemons);
  describeMessagingAfterNewSession(daemons);
  describeMessagingAfterNewSessionRestart(daemons);
}
