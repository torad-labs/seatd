import { describe, expect, test } from "bun:test";
import {
  DRAFT_WAIT_WINDOW_MS,
  PASTE_CONFIRM_WINDOW_MS,
  UNSTYLED_INPUT_BOX,
} from "#features/messaging/delivery.policy.ts";
import { builderA, type DurabilityDaemons, LOOP_MAX_ATTEMPTS } from "./_durability-world.ts";
import { accepted } from "./_messaging-world.ts";

function describeMessagingBaseline(daemons: DurabilityDaemons): void {
  describe("messaging baseline", () => {
    test("text already in the transcript when the message is sent does not confirm it", async () => {
      const world = await daemons.boot();
      world.transcripts.append(builderA, "host: ping");
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      await world.pump();
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("actuated");

      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
    });

    test("the baseline is the transcript as it stood before the paste, and a restart keeps it", async () => {
      const first = await daemons.boot();
      first.transcripts.append(builderA, "host: ping");
      const sent = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      expect(first.outbox.get(sent.messageId)?.baselineBytes).toBe("host: ping\n".length);
      expect(first.outbox.get(sent.messageId)?.priorMatches).toBe(1);

      const second = await first.restart();
      await second.pump();
      expect(second.outbox.get(sent.messageId)?.state).toBe("actuated");

      second.transcripts.append(builderA, "host: ping");
      const third = await second.restart();
      await third.pump();
      expect(third.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
    });

    test("a copy written between the send and the paste is another turn's, and does not confirm the message", async () => {
      const world = await daemons.boot();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      world.transcripts.append(builderA, "host: ping");

      await world.pump();
      expect(world.outbox.get(sent.messageId)?.priorMatches).toBe(1);
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("actuated");

      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
    });
  });
}

function describeMessagingBaselineEdges(daemons: DurabilityDaemons): void {
  describe("messaging baseline at the edges of a transcript", () => {
    test("a known transcript path with nothing written to it yet is a baseline of 0, and the first write confirms", async () => {
      const world = await daemons.boot();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      expect(world.outbox.get(sent.messageId)?.baselineBytes).toBe(0);
      expect(world.outbox.get(sent.messageId)?.priorMatches).toBe(0);

      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("actuated");

      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
    });

    test("a baseline that cannot be read enqueues nothing, and the key stays free for the retry", async () => {
      const world = await daemons.boot();
      const request = { recipient: "builder-a", text: "ping", idempotencyKey: "retry-me" };

      world.transcripts.breakReads();
      expect(() => world.messaging.sendMessage(request)).toThrow();
      expect(world.outbox.listForRecipient(builderA)).toHaveLength(0);

      world.transcripts.repairReads();
      const retried = accepted(world.messaging, request);
      expect(retried.state).toBe("queued");
      expect(world.outbox.listForRecipient(builderA)).toHaveLength(1);
    });
  });
}

function describeMessagingAnsweredLoops(daemons: DurabilityDaemons): void {
  describe("messaging answered loops", () => {
    test("a draft that stays in the input for the whole wait fails the row with nothing typed, the draft stays and a resend is safe", async () => {
      const world = await daemons.boot();
      world.terminal("builder-a").holdDraft("half a sentence the operator typed");
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      await world.pumpThrough();
      expect(world.outbox.get(sent.messageId)?.state).toBe("queued");
      world.clock.advance(DRAFT_WAIT_WINDOW_MS);
      await world.pumpThrough();
      expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
      expect(world.outbox.get(sent.messageId)?.failureReason).toBe(UNSTYLED_INPUT_BOX);
      expect(world.pasted).toEqual([]);
      expect(world.typed("builder-a")).toBe("");
      const shown = world.features.screens.readFrame(builderA);
      expect(shown.ok && shown.value.frame).toContain("half a sentence the operator typed");

      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("failed");
    });

    test("a loop that pasted but never saw its Enter clear the input leaves the row actuated, and the transcript confirms it", async () => {
      const world = await daemons.boot();
      world.terminal("builder-a").ignoreEnter();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      await world.pumpThrough();
      expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
      expect(world.outbox.get(sent.messageId)?.attempts).toBe(LOOP_MAX_ATTEMPTS);

      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
      expect(world.pasted).toHaveLength(1);
    });

    test("a loop that pasted but never saw its Enter clear the input, and never reached the transcript, settles unverifiable at the deadline", async () => {
      const world = await daemons.boot();
      world.terminal("builder-a").ignoreEnter();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      await world.pumpThrough();
      world.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("unverifiable");
      expect(world.pasted).toHaveLength(1);
    });
  });
}

function describeMessagingTranscriptNotWrittenYet(daemons: DurabilityDaemons): void {
  describe("messaging transcript not written yet", () => {
    test("a seat whose file is not known until its agent first writes takes its baseline from the poll that finds it, and a later copy confirms", async () => {
      const world = await daemons.boot();
      world.transcripts.markNotWrittenYet(builderA);
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      expect(world.outbox.get(sent.messageId)?.baselineBytes).toBeUndefined();

      await world.pump();
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");

      world.transcripts.append(builderA, "host: session started");
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
      expect(world.outbox.get(sent.messageId)?.baselineBytes).toBe("host: session started\n".length);

      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
    });

    test("the same seat settles unverifiable at the deadline when its agent never writes", async () => {
      const world = await daemons.boot();
      world.transcripts.markNotWrittenYet(builderA);
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      await world.pump();
      world.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("unverifiable");
    });
  });
}

/** What the baseline, the answered loops and a transcript not written yet must show over any outbox. */
export function defineBaselineContract(daemons: DurabilityDaemons): void {
  describeMessagingBaseline(daemons);
  describeMessagingBaselineEdges(daemons);
  describeMessagingAnsweredLoops(daemons);
  describeMessagingTranscriptNotWrittenYet(daemons);
}
