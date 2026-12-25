import { describe, expect, test } from "bun:test";
import { PASTE_CONFIRM_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import {
  builderA,
  type DurabilityDaemons,
  LOOP_MAX_ATTEMPTS,
  ONE_SECOND_MS,
  pastedUnder,
} from "./_durability-world.ts";
import { builderB, frameHash, pastes } from "./_messaging-outbox.ts";
import { accepted, settle } from "./_messaging-world.ts";
import { startUnawaited } from "./_unawaited.ts";

/** Far longer than any wait of the daemon's own. */
const AN_HOUR_MS = 3_600_000;

function describeMessagingBaseline(daemons: DurabilityDaemons): void {
  describe("messaging baseline", () => {
    test("a row stopped behind an operator stays queued, pastes once and counts only turns after that paste", async () => {
      const first = await daemons.boot();
      first.terminal("builder-a").holdEcho();
      startUnawaited(first.features.submit.submit(builderA, "the operator's own words"));
      await settle();
      first.transcripts.append(builderA, "host: ping");
      const sent = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      expect(first.outbox.get(sent.messageId)?.baselineBytes).toBe("host: ping\n".length);
      startUnawaited(first.pump());
      await settle();
      expect(first.outbox.get(sent.messageId)).toMatchObject({ state: "queued", priorMatches: 1 });

      const second = await first.restart();
      expect(second.outbox.get(sent.messageId)?.priorMatches).toBe(1);
      // Another turn lands while the row is queued. The intent must count both old copies.
      second.transcripts.append(builderA, "host: ping");
      await second.pump();
      await second.pump();
      expect(second.messaging.deliveryStatus(sent.messageId)?.state).toBe("actuated");
      expect(pastedUnder(first, second)).toEqual([
        { seat: builderA, text: "the operator's own words" },
        { seat: builderA, text: "host: ping" },
      ]);
      const oldCopies = 2;
      expect(second.outbox.get(sent.messageId)).toMatchObject({
        baselineBytes: "host: ping\nhost: ping\n".length,
        priorMatches: oldCopies,
      });

      second.transcripts.append(builderA, "host: ping");
      const third = await second.restart();
      await third.pump();
      expect(third.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
      expect(third.outbox.get(sent.messageId)?.claim?.ordinal).toBe(oldCopies + 1);
    });
  });
}

function describeTurnsWrittenOnEnter(daemons: DurabilityDaemons): void {
  describe("messaging baseline taken as the paste starts", () => {
    test("a turn written on Enter confirms in the same cycle, in a file hidden at the send or never written before", async () => {
      const [hidden, fresh] = [builderA, builderB];
      const world = await daemons.boot([hidden, fresh]);
      world.transcripts.append(hidden, "host: ping");
      world.transcripts.hideTranscript(hidden);
      const rows = [
        { seat: hidden, oldCopies: 1 },
        { seat: fresh, oldCopies: 0 },
      ].map(({ seat, oldCopies }) => {
        world.terminal(seat).onTurn((turn) => world.transcripts.append(seat, turn));
        const { messageId } = accepted(world.messaging, { recipient: seat, text: "ping" });
        return { seat, oldCopies, messageId };
      });
      expect(rows.map(({ messageId }) => world.outbox.get(messageId)?.baselineBytes)).toEqual([undefined, 0]);

      world.transcripts.revealTranscript(hidden);
      await world.pump();
      for (const { seat, oldCopies, messageId } of rows) {
        const stored = world.outbox.get(messageId);
        expect(stored, seat).toMatchObject({
          state: "confirmed",
          priorMatches: oldCopies,
          claim: { ordinal: oldCopies + 1 },
        });
        expect(stored?.lastCheck, seat).toBeUndefined();
        expect(world.messaging.deliveryStatus(messageId), seat).toEqual(stored);
      }
    });
  });
}

function describeMessagingBaselineEdges(daemons: DurabilityDaemons): void {
  describe("messaging baseline at the edges of a transcript", () => {
    test("a failed baseline frees the key; a read failure after retry persists only until confirmation", async () => {
      const world = await daemons.boot();
      const request = { recipient: "builder-a", text: "ping", idempotencyKey: "retry-me" };

      world.transcripts.breakReads();
      expect(() => world.messaging.sendMessage(request)).toThrow();
      expect(world.outbox.listForRecipient(builderA)).toHaveLength(0);

      world.transcripts.repairReads();
      const retried = accepted(world.messaging, request);
      expect(retried.state).toBe("queued");
      expect(world.outbox.listForRecipient(builderA)).toHaveLength(1);
      expect(world.outbox.get(retried.messageId)).toMatchObject({ baselineBytes: 0, priorMatches: 0 });

      world.transcripts.breakReads();
      await world.pump();
      const firstLook = world.outbox.get(retried.messageId);
      expect(firstLook?.state).toBe("actuated");
      expect(firstLook?.lastCheck).toBe("transcript-unreadable");

      // The same reason on the next poll leaves the row as it was written.
      world.clock.advance(ONE_SECOND_MS);
      await world.pump();
      expect(world.outbox.get(retried.messageId)).toEqual(firstLook);

      world.transcripts.repairReads();
      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(retried.messageId)?.state).toBe("confirmed");
      expect(world.messaging.deliveryStatus(retried.messageId)?.lastCheck).toBeUndefined();
    });
  });
}

function describeMessagingAnsweredLoops(daemons: DurabilityDaemons): void {
  describe("messaging answered loops", () => {
    test("a draft that stays in the input keeps the row waiting with nothing typed, across a restart too, and it goes once the draft does", async () => {
      const world = await daemons.boot();
      world.terminal("builder-a").holdDraft("half a sentence the operator typed");
      const drawnBefore = frameHash(world, builderA);
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      await world.pumpThrough();
      expect(world.outbox.get(sent.messageId)?.state).toBe("queued");
      world.clock.advance(AN_HOUR_MS);
      await world.pumpThrough();
      expect(world.outbox.get(sent.messageId)?.state).toBe("queued");
      expect(world.pasted).toEqual([]);
      expect(world.typed("builder-a")).toBe("");
      expect(frameHash(world, builderA)).toBe(drawnBefore);
      const shown = world.features.screens.readFrame(builderA);
      expect(shown.ok && shown.value.frame).toContain("half a sentence the operator typed");

      const next = await world.restart({ afterMs: AN_HOUR_MS });
      next.terminal("builder-a").holdDraft("half a sentence the operator typed");
      await next.pumpThrough();
      const waiting = next.messaging.deliveryStatus(sent.messageId);
      expect(waiting?.state).toBe("queued");
      expect(waiting && next.messaging.waitReasonOf(waiting)).toBe("draft-in-input");
      next.terminal("builder-a").holdDraft("");
      await next.pumpThrough();
      expect(next.outbox.get(sent.messageId)?.state).toBe("actuated");
      expect(pastes(next)).toEqual(["builder-a: host: ping"]);
    });
  });
}

function describeUnclearedPastes(daemons: DurabilityDaemons): void {
  describe("messaging without a cleared prompt", () => {
    test("when Enter never clears, one recorded turn confirms just one paste and the other expires without replay", async () => {
      const world = await daemons.boot(["builder-a", "builder-b"]);
      world.terminal("builder-a").ignoreEnter();
      world.terminal("builder-b").ignoreEnter();
      const first = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      await world.pumpThrough();
      const stored = world.outbox.get(first.messageId);
      expect(stored?.state).toBe("actuated");
      expect(stored?.attempts).toBe(LOOP_MAX_ATTEMPTS);
      expect(stored?.failureReason).toBeUndefined();
      expect(stored?.screenHash).toBe(frameHash(world, builderA));
      expect(pastes(world)).toEqual(["builder-a: host: ping"]);

      const second = accepted(world.messaging, { recipient: "builder-b", text: "ping" });
      await world.pumpThrough();
      expect(world.outbox.get(second.messageId)?.attempts).toBe(LOOP_MAX_ATTEMPTS);
      expect(pastes(world)).toEqual(["builder-a: host: ping", "builder-b: host: ping"]);
      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(first.messageId)?.state).toBe("confirmed");
      expect(world.messaging.deliveryStatus(second.messageId)?.state).toBe("actuated");

      world.clock.advance(PASTE_CONFIRM_WINDOW_MS - 1);
      await world.pump();
      expect(world.outbox.get(second.messageId)?.state).toBe("actuated");
      world.clock.advance(1);
      await world.pump();
      expect(world.outbox.get(second.messageId)).toMatchObject({
        state: "unverifiable",
        lastCheck: "transcript-missing",
      });
      expect(world.messaging.deliveryStatus(second.messageId)?.state).toBe("unverifiable");
      expect(world.messaging.deliveryStatus(first.messageId)?.state).toBe("confirmed");
      expect(world.pasted).toHaveLength(2);
    });
  });
}

/** What the baseline and the answered loops must show over any outbox. */
export function defineBaselineContract(daemons: DurabilityDaemons): void {
  describeMessagingBaseline(daemons);
  describeTurnsWrittenOnEnter(daemons);
  describeMessagingBaselineEdges(daemons);
  describeMessagingAnsweredLoops(daemons);
  describeUnclearedPastes(daemons);
}
