import { describe, expect, test } from "bun:test";
import { PASTE_CONFIRM_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import { type DurabilityDaemons, ONE_SECOND_MS } from "./_durability-world.ts";
import { builderA } from "./_messaging-outbox.ts";
import { accepted } from "./_messaging-world.ts";

/** The "continue" messages confirmed in the first session's file before the one the tests look at. */
const EARLIER_CONTINUES = 3;

function describeMessagingWithoutAttribution(daemons: DurabilityDaemons): void {
  describe("messaging to a seat no transcript is attributed to at the send", () => {
    test("only copies after discovery can confirm, even after a failed read and restart", async () => {
      const world = await daemons.boot();
      world.transcripts.append(builderA, "host: ping");
      world.transcripts.append(builderA, "host: pong");
      world.transcripts.hideTranscript(builderA);
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      const early = accepted(world.messaging, { recipient: "builder-a", text: "pong" });
      expect(world.outbox.get(sent.messageId)?.baselineBytes).toBeUndefined();

      await world.pump();
      expect(world.outbox.get(sent.messageId)?.lastCheck).toBe("transcript-missing");
      // Only the second paste lands before discovery. Its new copy is now part of its baseline too.
      world.transcripts.append(builderA, "host: pong");
      world.transcripts.revealTranscript(builderA);
      await world.pump();
      expect(world.outbox.get(sent.messageId)).toMatchObject({
        state: "actuated",
        lastCheck: "no-new-match",
        priorMatches: 1,
      });
      expect(world.outbox.get(early.messageId)).toMatchObject({ state: "actuated", priorMatches: 2 });

      world.transcripts.breakReads();
      world.clock.advance(ONE_SECOND_MS);
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("transcript-unreadable");
      world.transcripts.repairReads();
      const restarted = await world.restart();
      expect(restarted.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("transcript-unreadable");
      restarted.clock.advance(ONE_SECOND_MS);
      await restarted.pump();
      expect(restarted.outbox.get(sent.messageId)?.state).toBe("actuated");
      expect(restarted.messaging.deliveryStatus(sent.messageId)?.state).toBe("actuated");
      expect(restarted.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("no-new-match");

      restarted.transcripts.append(builderA, "host: ping");
      await restarted.pump();
      expect(restarted.outbox.get(sent.messageId)?.state).toBe("confirmed");
      expect(restarted.outbox.get(early.messageId)?.state).toBe("actuated");

      restarted.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      await restarted.pump();
      expect(restarted.outbox.get(early.messageId)).toMatchObject({
        state: "unverifiable",
        lastCheck: "no-new-match",
      });
    });
  });
}

function describeMessagingAfterNewSession(daemons: DurabilityDaemons): void {
  describe("messaging after the seat's agent starts a new session", () => {
    test("each new file can confirm from its first copy despite the old file's claims, even across restart", async () => {
      const world = await daemons.boot();
      const request = { recipient: "builder-a", text: "continue" };
      for (let round = 0; round < EARLIER_CONTINUES; round += 1) {
        world.clock.advance(1);
        const earlier = accepted(world.messaging, request);
        await world.pump();
        world.transcripts.append(builderA, "host: continue");
        await world.pump();
        expect(world.messaging.deliveryStatus(earlier.messageId)?.state).toBe("confirmed");
      }

      world.clock.advance(1);
      const fourth = accepted(world.messaging, request);
      world.clock.advance(1);
      const fifth = accepted(world.messaging, request);
      await world.pump();
      expect(world.outbox.get(fourth.messageId)?.priorMatches).toBe(EARLIER_CONTINUES);
      expect(world.outbox.get(fifth.messageId)?.priorMatches).toBe(EARLIER_CONTINUES);

      world.transcripts.startNewSession(builderA);
      world.transcripts.append(builderA, "host: something else");
      await world.pump();
      expect(world.messaging.deliveryStatus(fourth.messageId)?.state).toBe("actuated");
      world.transcripts.append(builderA, "host: continue");
      await world.pump();
      expect(world.messaging.deliveryStatus(fourth.messageId)?.state).toBe("confirmed");
      expect(world.messaging.deliveryStatus(fifth.messageId)?.state).toBe("actuated");

      world.transcripts.startNewSession(builderA);
      world.transcripts.append(builderA, "host: continue");
      const restarted = await world.restart();
      await restarted.pump();
      expect(restarted.messaging.deliveryStatus(fifth.messageId)?.state).toBe("confirmed");
      expect(restarted.outbox.get(fifth.messageId)?.claim?.ordinal).toBe(1);
    });
  });
}

function describeMessagingAfterNewSessionRestart(daemons: DurabilityDaemons): void {
  describe("a change of session while the message is queued", () => {
    test("changing session before each paste resets the baseline both locally and across daemon restarts", async () => {
      const first = await daemons.boot();
      const request = { recipient: "builder-a", text: "continue" };
      first.transcripts.append(builderA, "host: an earlier turn in the first session");
      const local = accepted(first.messaging, request);

      first.transcripts.startNewSession(builderA);
      await first.pump();
      expect(first.outbox.get(local.messageId)?.baselineBytes).toBe(0);
      first.transcripts.append(builderA, "host: continue");
      first.transcripts.append(
        builderA,
        "host: a later turn that takes the new file past the old one's size",
      );
      await first.pump();
      expect(first.messaging.deliveryStatus(local.messageId)?.state).toBe("confirmed");

      // This time even a claim for the same text in the old file must not follow the queued row.
      const queued = accepted(first.messaging, request);
      expect(first.outbox.get(queued.messageId)?.priorMatches).toBe(1);
      first.transcripts.startNewSession(builderA);
      const second = await first.restart();
      await second.pump();
      expect(second.outbox.get(queued.messageId)?.baselineBytes).toBe(0);
      second.transcripts.append(builderA, "host: continue");
      second.transcripts.append(
        builderA,
        "host: a still later turn that takes the third file past the second one's size",
      );
      const third = await second.restart();
      await third.pump();
      expect(third.messaging.deliveryStatus(queued.messageId)?.state).toBe("confirmed");
    });
  });
}

/** What a seat with no transcript at the send and a seat whose agent starts a new session must show over any outbox. */
export function defineSessionContract(daemons: DurabilityDaemons): void {
  describeMessagingWithoutAttribution(daemons);
  describeMessagingAfterNewSession(daemons);
  describeMessagingAfterNewSessionRestart(daemons);
}
