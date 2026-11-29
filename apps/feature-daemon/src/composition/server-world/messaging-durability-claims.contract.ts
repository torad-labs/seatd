import { describe, expect, test } from "bun:test";
import { PASTE_CONFIRM_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import {
  builderA,
  type DurabilityDaemons,
  FLOOD_CLAIM_KEYS,
  floodSeat,
  ONE_SECOND_MS,
} from "./_durability-world.ts";
import { accepted } from "./_messaging-world.ts";

function describeMessagingClaims(daemons: DurabilityDaemons): void {
  describe("messaging transcript claims", () => {
    test("two identical messages need two occurrences, across a restart too", async () => {
      const first = await daemons.boot();
      const one = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      first.clock.advance(1);
      const two = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      await first.pump();

      first.transcripts.append(builderA, "host: ping");
      await first.pump();
      expect(first.messaging.deliveryStatus(one.messageId)?.state).toBe("confirmed");
      expect(first.messaging.deliveryStatus(two.messageId)?.state).toBe("actuated");

      // The one occurrence in the file is still the first message's after the daemon restarts.
      const restarted = await first.restart();
      await restarted.pump();
      expect(restarted.messaging.deliveryStatus(two.messageId)?.state).toBe("actuated");

      restarted.transcripts.append(builderA, "host: ping");
      await restarted.pump();
      expect(restarted.messaging.deliveryStatus(two.messageId)?.state).toBe("confirmed");
    });
  });
}

function describeMessagingClaimsFlood(daemons: DurabilityDaemons): void {
  describe("messaging transcript claims over a flood of messages", () => {
    test("a daemon that has seen more distinct messages than its claim cache holds keeps confirming them", async () => {
      const world = await daemons.bootFlood();
      const sent: string[] = [];
      for (let n = 0; n <= FLOOD_CLAIM_KEYS; n += 1) {
        world.clock.advance(1);
        sent.push(accepted(world.messaging, { recipient: floodSeat(n), text: `message ${n}` }).messageId);
      }
      await world.pump();
      for (let n = 0; n <= FLOOD_CLAIM_KEYS; n += 1) {
        world.transcripts.append(floodSeat(n), `host: message ${n}`);
      }
      await world.pump();

      expect(sent.map((messageId) => world.messaging.deliveryStatus(messageId)?.state)).toEqual(
        sent.map(() => "confirmed"),
      );

      // The next distinct message confirms as well: the cache dropped old keys, it did not fill up.
      world.clock.advance(1);
      const later = accepted(world.messaging, { recipient: builderA, text: "one more" });
      await world.pump();
      world.transcripts.append(builderA, "host: one more");
      await world.pump();
      expect(world.messaging.deliveryStatus(later.messageId)?.state).toBe("confirmed");
    });
  });
}

function describeMessagingClaimsDropped(daemons: DurabilityDaemons): void {
  describe("messaging transcript claims past the cache", () => {
    test("a text whose cache entry was dropped still remembers which occurrences confirmed rows took", async () => {
      const world = await daemons.bootFlood();
      const one = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      world.clock.advance(1);
      const two = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      await world.pump();
      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(one.messageId)?.state).toBe("confirmed");
      expect(world.messaging.deliveryStatus(two.messageId)?.state).toBe("actuated");

      // Enough other texts confirm in one cycle to push "ping" out of the cache.
      for (let n = 0; n <= FLOOD_CLAIM_KEYS; n += 1) {
        world.clock.advance(1);
        accepted(world.messaging, { recipient: floodSeat(n), text: `flood ${n}` });
      }
      await world.pump();
      for (let n = 0; n <= FLOOD_CLAIM_KEYS; n += 1) {
        world.transcripts.append(floodSeat(n), `host: flood ${n}`);
      }
      await world.pump();

      // The one occurrence in the file is still the first message's, not free for the second.
      await world.pump();
      expect(world.messaging.deliveryStatus(two.messageId)?.state).toBe("actuated");

      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(two.messageId)?.state).toBe("confirmed");
    });

    test("a second copy all earlier rows have claimed is no new match for the row still waiting", async () => {
      const world = await daemons.boot();
      const one = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      world.clock.advance(1);
      const two = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      await world.pump();
      world.transcripts.append(builderA, "host: ping");
      await world.pump();

      expect(world.messaging.deliveryStatus(one.messageId)?.lastCheck).toBeUndefined();
      expect(world.messaging.deliveryStatus(two.messageId)?.state).toBe("actuated");
      expect(world.messaging.deliveryStatus(two.messageId)?.lastCheck).toBe("no-new-match");
    });
  });
}

function describeMessagingPastConfirmWindow(daemons: DurabilityDaemons): void {
  describe("messaging past the confirm window", () => {
    test("a row whose next look comes after its window still confirms when its text is there", async () => {
      const world = await daemons.boot();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");

      world.transcripts.append(builderA, "host: ping");
      world.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.state).toBe("confirmed");
    });

    test("a row whose text is not there on its last look ends unverifiable with what that look found", async () => {
      const world = await daemons.boot();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.lastCheck).toBe("transcript-missing");

      world.transcripts.append(builderA, "host: something else");
      world.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.state).toBe("unverifiable");
      expect(world.outbox.get(sent.messageId)?.lastCheck).toBe("no-new-match");
    });

    test("deliveryStatus past the window gives the row its last look, and the outbox keeps the answer it gave", async () => {
      const world = await daemons.boot();
      const landed = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      world.clock.advance(1);
      const lost = accepted(world.messaging, { recipient: "builder-a", text: "pong" });
      await world.pump();

      world.transcripts.append(builderA, "host: ping");
      world.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      expect(world.messaging.deliveryStatus(landed.messageId)?.state).toBe("confirmed");
      expect(world.outbox.get(landed.messageId)?.state).toBe("confirmed");
      expect(world.messaging.deliveryStatus(lost.messageId)?.state).toBe("unverifiable");
      expect(world.outbox.get(lost.messageId)?.state).toBe("unverifiable");

      const restarted = await world.restart();
      await restarted.pump();
      expect(restarted.outbox.get(landed.messageId)?.state).toBe("confirmed");
      expect(restarted.outbox.get(lost.messageId)?.state).toBe("unverifiable");
    });
  });
}

function describeMessagingLastCheck(daemons: DurabilityDaemons): void {
  describe("messaging last check", () => {
    test("a transcript that is not written yet is recorded as missing, and the deadline keeps the reason", async () => {
      const world = await daemons.boot();
      world.transcripts.markNotWrittenYet(builderA);
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("actuated");
      expect(world.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("transcript-missing");

      world.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("unverifiable");
      expect(world.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("transcript-missing");
      const second = await world.restart();
      await second.pump();
      const third = await second.restart();
      expect(third.messaging.deliveryStatus(sent.messageId)?.state).toBe("unverifiable");
      expect(third.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("transcript-missing");
    });

    test("a located file that is not written yet is missing too, not unreadable", async () => {
      const world = await daemons.boot();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      await world.pump();
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("transcript-missing");

      world.transcripts.append(builderA, "host: something else");
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("no-new-match");
    });
  });
}

function describeMessagingLastCheckPolls(daemons: DurabilityDaemons): void {
  describe("messaging last check across polls", () => {
    test("an unreadable transcript is recorded once, and the confirmation that follows clears it", async () => {
      const world = await daemons.boot();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      world.transcripts.breakReads();
      await world.pump();
      const firstLook = world.outbox.get(sent.messageId);
      expect(firstLook?.state).toBe("actuated");
      expect(firstLook?.lastCheck).toBe("transcript-unreadable");

      // The same reason on the next poll leaves the row as it was written.
      world.clock.advance(ONE_SECOND_MS);
      await world.pump();
      expect(world.outbox.get(sent.messageId)).toEqual(firstLook);

      world.transcripts.repairReads();
      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
      expect(world.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBeUndefined();
    });

    test("the reason follows what each poll found, and a restarted daemon reads the latest one", async () => {
      const first = await daemons.boot();
      first.transcripts.append(builderA, "host: ping");
      const sent = accepted(first.messaging, { recipient: "builder-a", text: "ping" });

      await first.pump();
      expect(first.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("no-new-match");

      first.transcripts.breakReads();
      first.clock.advance(ONE_SECOND_MS);
      await first.pump();
      expect(first.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("transcript-unreadable");

      first.transcripts.repairReads();
      const restarted = await first.restart();
      expect(restarted.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("transcript-unreadable");
      restarted.clock.advance(ONE_SECOND_MS);
      await restarted.pump();
      expect(restarted.messaging.deliveryStatus(sent.messageId)?.state).toBe("actuated");
      expect(restarted.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("no-new-match");
    });
  });
}

function describeMessagingLastCheckOnFirstPoll(daemons: DurabilityDaemons): void {
  describe("messaging last check on a first poll", () => {
    test("a row that confirms on its first poll never carries a reason", async () => {
      const world = await daemons.boot();
      // The agent writes the turn as it takes the Enter, while the closed loop is still answering, so the
      // cycle's first look finds it.
      world.terminal("builder-a").onTurn((turn) => world.transcripts.append(builderA, turn));
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
      expect(world.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBeUndefined();
    });
  });
}

/** What the transcript claims, the confirm window and the last check must show over any outbox. */
export function defineClaimsContract(daemons: DurabilityDaemons): void {
  describeMessagingClaims(daemons);
  describeMessagingClaimsFlood(daemons);
  describeMessagingClaimsDropped(daemons);
  describeMessagingPastConfirmWindow(daemons);
  describeMessagingLastCheck(daemons);
  describeMessagingLastCheckPolls(daemons);
  describeMessagingLastCheckOnFirstPoll(daemons);
}
