import { describe, expect, test } from "bun:test";
import { PASTE_CONFIRM_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import { builderA, type DurabilityDaemons, FLOOD_CLAIM_KEYS, floodSeat } from "./_durability-world.ts";
import { builderB } from "./_messaging-outbox.ts";
import { accepted, type MessagingWorld } from "./_messaging-world.ts";

async function floodClaimCache(world: MessagingWorld): Promise<string[]> {
  // Enough other texts confirm in one cycle to push "ping" out of the cache.
  const sent: string[] = [];
  for (let n = 0; n <= FLOOD_CLAIM_KEYS; n += 1) {
    world.clock.advance(1);
    sent.push(accepted(world.messaging, { recipient: floodSeat(n), text: `flood ${n}` }).messageId);
  }
  await world.pump();
  for (let n = 0; n <= FLOOD_CLAIM_KEYS; n += 1) {
    world.transcripts.append(floodSeat(n), `host: flood ${n}`);
  }
  await world.pump();
  return sent;
}

function describeMessagingClaims(daemons: DurabilityDaemons): void {
  describe("messaging transcript claims", () => {
    test("a single occurrence stays claimed across restart and cache eviction until a second copy lands", async () => {
      const first = await daemons.bootFlood();
      const one = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      first.clock.advance(1);
      const two = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      await first.pump();
      await first.pump();
      // The file is located but not written yet, not unreadable.
      expect(first.messaging.deliveryStatus(two.messageId)?.lastCheck).toBe("transcript-missing");
      first.transcripts.append(builderA, "host: something else");
      await first.pump();
      expect(first.messaging.deliveryStatus(two.messageId)?.lastCheck).toBe("no-new-match");

      first.transcripts.append(builderA, "host: ping");
      await first.pump();
      expect(first.messaging.deliveryStatus(one.messageId)?.state).toBe("confirmed");
      expect(first.messaging.deliveryStatus(one.messageId)?.lastCheck).toBeUndefined();
      expect(first.messaging.deliveryStatus(two.messageId)).toMatchObject({
        state: "actuated",
        lastCheck: "no-new-match",
      });

      const world = await first.restart();
      await world.pump();
      expect(world.messaging.deliveryStatus(two.messageId)?.state).toBe("actuated");

      const sent = await floodClaimCache(world);
      expect(sent.map((id) => world.messaging.deliveryStatus(id)?.state)).toEqual(
        sent.map(() => "confirmed"),
      );
      // The one occurrence in the file is still the first message's, not free for the second.
      await world.pump();
      expect(world.messaging.deliveryStatus(two.messageId)?.state).toBe("actuated");

      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(two.messageId)?.state).toBe("confirmed");
      expect(world.outbox.get(two.messageId)?.claim?.ordinal).toBe(2);

      // Eviction frees room for a new key even after the old one has been read back.
      world.clock.advance(1);
      const later = accepted(world.messaging, { recipient: builderA, text: "one more" });
      await world.pump();
      world.transcripts.append(builderA, "host: one more");
      await world.pump();
      expect(world.messaging.deliveryStatus(later.messageId)?.state).toBe("confirmed");
    });
  });
}

function describeMessagingPastConfirmWindow(daemons: DurabilityDaemons): void {
  describe("messaging past the confirm window", () => {
    test("status and the deadline pump agree, claim distinct copies and keep their answers across restart", async () => {
      const world = await daemons.boot();
      const ping = { recipient: "builder-a", text: "ping" };
      const pong = { ...ping, text: "pong" };
      const landed = accepted(world.messaging, ping);
      const lost = accepted(world.messaging, pong);
      world.clock.advance(1);
      const polled = accepted(world.messaging, ping);
      const missing = accepted(world.messaging, pong);
      await world.pump();
      expect(world.outbox.get(polled.messageId)?.state).toBe("actuated");
      expect(world.outbox.get(missing.messageId)?.lastCheck).toBe("transcript-missing");

      world.transcripts.append(builderA, "host: ping");
      world.transcripts.append(builderA, "host: ping");
      world.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      const found = world.messaging.deliveryStatus(landed.messageId);
      expect(found).toMatchObject({ state: "confirmed", claim: { ordinal: 1 } });
      expect(world.outbox.get(landed.messageId)).toEqual(found);
      expect(world.outbox.get(lost.messageId)?.state).toBe("actuated");
      const status = world.messaging.deliveryStatus(lost.messageId);
      expect(status).toMatchObject({ state: "unverifiable", lastCheck: "no-new-match" });
      expect(world.outbox.get(lost.messageId)).toEqual(status);

      // The pump must still give both untouched rows their own last look.
      expect(world.outbox.get(polled.messageId)?.state).toBe("actuated");
      expect(world.outbox.get(missing.messageId)?.state).toBe("actuated");
      await world.pump();
      expect(world.outbox.get(polled.messageId)).toMatchObject({ state: "confirmed", claim: { ordinal: 2 } });
      expect(world.outbox.get(missing.messageId)).toMatchObject({
        state: "unverifiable",
        lastCheck: "no-new-match",
      });

      const restarted = await world.restart();
      await restarted.pump();
      expect(restarted.outbox.get(landed.messageId)?.state).toBe("confirmed");
      expect(restarted.outbox.get(lost.messageId)).toEqual(status);
      expect(restarted.outbox.get(polled.messageId)?.claim?.ordinal).toBe(2);
      expect(restarted.outbox.get(missing.messageId)?.state).toBe("unverifiable");
    });
  });
}

function describeMessagingLastCheck(daemons: DurabilityDaemons): void {
  describe("messaging last check", () => {
    test("a first write sets only its seat's baseline; an unwritten file stays missing through deadline and restart", async () => {
      const world = await daemons.boot(["builder-a", "builder-b"]);
      world.transcripts.markNotWrittenYet(builderA);
      world.transcripts.markNotWrittenYet(builderB);
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      const polled = accepted(world.messaging, { recipient: "builder-a", text: "pong" });
      const late = accepted(world.messaging, { recipient: "builder-b", text: "ping" });
      expect(world.outbox.get(late.messageId)?.baselineBytes).toBeUndefined();

      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)).toMatchObject({
        state: "actuated",
        lastCheck: "transcript-missing",
      });
      await world.pump();
      expect(world.outbox.get(late.messageId)?.state).toBe("actuated");

      world.transcripts.append(builderB, "host: session started");
      await world.pump();
      expect(world.outbox.get(late.messageId)).toMatchObject({
        state: "actuated",
        baselineBytes: "host: session started\n".length,
      });
      world.transcripts.append(builderB, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(late.messageId)?.state).toBe("confirmed");

      world.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      const status = world.messaging.deliveryStatus(sent.messageId);
      expect(status?.state).toBe("unverifiable");
      expect(status?.lastCheck).toBe("transcript-missing");
      expect(world.outbox.get(sent.messageId)).toEqual(status);
      // An untouched row must reach the same outcome when the pump, not deliveryStatus, sees the deadline.
      expect(world.outbox.get(polled.messageId)?.state).toBe("actuated");
      await world.pump();
      expect(world.outbox.get(polled.messageId)).toMatchObject({
        state: "unverifiable",
        lastCheck: "transcript-missing",
      });
      const second = await world.restart();
      await second.pump();
      const third = await second.restart();
      expect(third.messaging.deliveryStatus(sent.messageId)?.state).toBe("unverifiable");
      expect(third.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBe("transcript-missing");
    });
  });
}

/** What the transcript claims, the confirm window and the last check must show over any outbox. */
export function defineClaimsContract(daemons: DurabilityDaemons): void {
  describeMessagingClaims(daemons);
  describeMessagingPastConfirmWindow(daemons);
  describeMessagingLastCheck(daemons);
}
