import { describe, expect, test } from "bun:test";
import { PASTE_CONFIRM_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import type { SendReceipt } from "#features/messaging/delivery.types.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { createDispatcher } from "#server/dispatch.service.ts";
import { host, replyOf, stringAt } from "./_dispatch-world.ts";
import {
  builderA,
  DOWNTIME_PAST_WINDOW_MS,
  type DurabilityDaemons,
  ENTER,
  pastedUnder,
  pasteOf,
} from "./_durability-world.ts";
import { pastes } from "./_messaging-outbox.ts";
import { accepted, type MessagingWorld, seatName, settle } from "./_messaging-world.ts";
import { startUnawaited } from "./_unawaited.ts";

/** The connection every send here comes on, which the test never drops. */
const KEPT_CONNECTION: AbortSignal = new AbortController().signal;

async function sendTo(
  world: MessagingWorld,
  seat: string,
  text: string,
  idempotencyKey = "fleet:brief:1",
): Promise<string> {
  const { features, clock } = world;
  const dispatcher = createDispatcher({ features: features.ports, clock, logger: features.logger });
  const args = { seat, text, idempotencyKey };
  const reply = replyOf(
    await dispatcher.execute({ principal: host, verb: "sendMessage", args, connectionLost: KEPT_CONNECTION }),
  );
  return stringAt(reply, "messageId");
}

function addressOf(world: MessagingWorld): string {
  const episode = world.features.seats.liveRun(builderA);
  if (episode === undefined) {
    throw new Error("builder-a is not live");
  }
  return formatSeatId(episode);
}

async function replaceWorker(world: MessagingWorld): Promise<void> {
  await world.features.seats.kill(builderA);
  await world.seat(builderA);
}

function describeEpisodeTargets(daemons: DurabilityDaemons): void {
  describe("sendMessage addressed to an episode", () => {
    test("an id survives rename and retries, but not replacement in the same millisecond", async () => {
      const world = await daemons.boot();
      const address = addressOf(world);
      const first = await sendTo(world, address, "first");
      expect(world.features.seats.rename(builderA, seatName("renamed")).ok).toBe(true);
      expect(await sendTo(world, address, "retry")).toBe(first);
      await world.pump();
      expect(world.pasted).toEqual([{ seat: builderA, text: "host: first" }]);

      const queued = await sendTo(world, address, "old brief", "fleet:another:1");
      await replaceWorker(world);
      world.transcripts.append(builderA, "host: first");
      const next = await sendTo(world, addressOf(world), "new brief");
      expect(next).not.toBe(first);
      await world.pump();
      expect(world.messaging.deliveryStatus(first)?.state).toBe("actuated");
      expect(world.messaging.deliveryStatus(queued)).toMatchObject({
        state: "failed",
        failureReason: "seat gone",
      });
      expect(world.pasted.map((paste) => paste.text)).toEqual(["host: first", "host: new brief"]);
    });
  });
}

function describeEpisodeRestart(daemons: DurabilityDaemons): void {
  describe("episode delivery across restart", () => {
    test("an episode that exits on Enter leaves an unverifiable receipt, never a replay on restart", async () => {
      const first = await daemons.boot();
      const id = await sendTo(first, addressOf(first), "one brief");
      const worker = first.features.processOf(builderA);
      const turns: string[] = [];
      first.terminal(builderA).onTurn((turn) => {
        turns.push(turn);
        worker.exit({ code: 0, signal: undefined });
      });

      await first.pump();
      expect(turns).toEqual(["host: one brief"]);
      expect(first.messaging.deliveryStatus(id)).toMatchObject({
        state: "unverifiable",
        attempts: 1,
        actuatedAt: first.clock.now(),
      });
      expect(first.outbox.get(id)?.failureReason).toBeUndefined();
      expect(first.outbox.get(id)?.screenHash).toBeUndefined();

      const restarted = await first.restart();
      restarted.transcripts.append(builderA, "host: one brief");
      await restarted.pump();
      expect(restarted.messaging.deliveryStatus(id)).toMatchObject({ state: "unverifiable", attempts: 1 });
      expect(pastedUnder(first, restarted)).toEqual([{ seat: builderA, text: "host: one brief" }]);
    });

    test("after restart a modal-held id cannot reach a replacement; the name behind it still does", async () => {
      const first = await daemons.boot();
      first.terminal(builderA).showModal();
      const pinned = await sendTo(first, addressOf(first), "only this episode");
      const named = await sendTo(first, builderA, "any episode");
      expect(named).not.toBe(pinned);
      await first.pump();
      expect(first.outbox.get(pinned)?.heldAt).toBeDefined();
      expect(first.outbox.get(named)?.state).toBe("queued");

      const restarted = await first.restart();
      await replaceWorker(restarted);
      await restarted.pump();
      expect(restarted.messaging.deliveryStatus(pinned)).toMatchObject({
        state: "failed",
        failureReason: "seat gone",
        recipient: builderA,
        idempotencyKey: "fleet:brief:1",
      });
      expect(restarted.messaging.deliveryStatus(named)?.state).toBe("actuated");
      expect(pastedUnder(first, restarted)).toEqual([{ seat: builderA, text: "host: any episode" }]);
    });
  });
}

function describeMessagingDuplicateSends(daemons: DurabilityDaemons): void {
  describe("messaging duplicate sends", () => {
    test("the same key landing while the baseline is read answers with the row that got there first", async () => {
      const world = await daemons.boot();
      const request = { recipient: "builder-a", text: "ping", idempotencyKey: "same-key" };

      const rival: { receipt?: SendReceipt } = {};
      world.transcripts.beforeNextRead(() => {
        rival.receipt = accepted(world.messaging, request);
      });
      const sent = accepted(world.messaging, request);

      expect(rival.receipt).toBeDefined();
      expect(sent.messageId).toBe(rival.receipt?.messageId ?? "");
      expect(world.outbox.listForRecipient(builderA)).toHaveLength(1);

      // The first copy appears before the paste. Only the second, written on Enter, belongs to the winner.
      expect(world.outbox.get(sent.messageId)?.baselineBytes).toBe(0);
      world.transcripts.append(builderA, "host: ping");
      world.terminal("builder-a").onTurn((turn) => world.transcripts.append(builderA, turn));
      await world.pump();
      expect(world.pasted).toEqual([{ seat: builderA, text: "host: ping" }]);
      expect(world.outbox.get(sent.messageId)).toMatchObject({ priorMatches: 1, claim: { ordinal: 2 } });
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
      expect(world.messaging.deliveryStatus(sent.messageId)?.lastCheck).toBeUndefined();
    });
  });
}

function describeMessagingAfterStopWhileWaiting(daemons: DurabilityDaemons): void {
  describe("messaging after a daemon stopped mid-actuation", () => {
    test("a daemon down for longer than the confirm window still confirms a paste that had landed, on the row's last look", async () => {
      const first = await daemons.boot();
      const sent = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      // The paste lands, and the daemon stops before the loop sees its echo.
      first.terminal("builder-a").hidePastes();
      startUnawaited(first.pump());
      await settle();
      expect(first.outbox.get(sent.messageId)?.state).toBe("actuating");

      first.transcripts.append(builderA, "host: ping");
      const second = await first.restart({ afterMs: PASTE_CONFIRM_WINDOW_MS + DOWNTIME_PAST_WINDOW_MS });
      await second.pump();
      expect(second.outbox.get(sent.messageId)).toMatchObject({
        state: "confirmed",
        actuatedAt: first.clock.now(),
      });
      expect(pastedUnder(first, second)).toEqual([{ seat: builderA, text: "host: ping" }]);
    });
  });
}

function describeMessagingAfterStopOnLastLook(daemons: DurabilityDaemons): void {
  describe("messaging after a daemon stopped mid-actuation, settled by the transcript", () => {
    test("recovery without replay: landed confirms, missing waits for the deadline, no transcript settles at once", async () => {
      const seats = ["builder-a", "builder-b", "builder-c"];
      const first = await daemons.boot(seats);
      const untracked = first.terminal("builder-c");
      first.transcripts.markWithoutTranscript(untracked.seat);
      const landed = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      const lost = accepted(first.messaging, { recipient: "builder-b", text: "ping" });
      first.terminal("builder-a").hidePastes();
      first.terminal("builder-b").hidePastes();
      const unverifiable = accepted(first.messaging, { recipient: untracked.seat, text: "ping" });
      untracked.hidePastes();
      startUnawaited(first.pump());
      await settle();
      expect(first.outbox.get(landed.messageId)?.state).toBe("actuating");
      expect(first.outbox.get(lost.messageId)?.state).toBe("actuating");
      expect(first.outbox.get(unverifiable.messageId)?.state).toBe("actuating");
      const interrupted = pastes(first);
      expect(interrupted).toHaveLength(seats.length);
      expect(interrupted).toContain("builder-a: host: ping");
      expect(interrupted).toContain("builder-b: host: ping");
      expect(interrupted).toContain("builder-c: host: ping");

      first.transcripts.append(builderA, "host: ping");
      const second = await first.restart();
      await second.pump();
      expect(second.messaging.deliveryStatus(landed.messageId)?.state).toBe("confirmed");
      expect(second.outbox.get(lost.messageId)?.state).toBe("actuated");
      expect(second.messaging.deliveryStatus(unverifiable.messageId)?.state).toBe("unverifiable");
      expect(second.pasted).toEqual([]);

      second.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      await second.pump();
      expect(second.messaging.deliveryStatus(lost.messageId)?.state).toBe("unverifiable");
      expect(second.pasted).toEqual([]);
    });
  });
}

function describeMessagingAfterStopOverlap(daemons: DurabilityDaemons): void {
  describe("messaging after a daemon stopped mid-actuation, and pumps that overlap", () => {
    test("pumps never overlap: a slow paste is not repeated and its seat is never pasted into twice at once", async () => {
      const world = await daemons.boot();
      const turns: string[] = [];
      world.terminal("builder-a").onTurn((turn) => turns.push(turn));
      const release = world.terminal("builder-a").holdEcho();

      const one = accepted(world.messaging, { recipient: "builder-a", text: "first" });
      const firstPump = world.pump();
      const two = accepted(world.messaging, { recipient: "builder-a", text: "second" });
      const secondPump = world.pump();
      await settle();
      expect(world.pasted.map((paste) => paste.text)).toEqual(["host: first"]);
      expect(world.outbox.get(two.messageId)?.state).toBe("queued");

      release();
      await Promise.all([firstPump, secondPump]);

      expect(world.pasted.map((paste) => paste.text)).toEqual(["host: first", "host: second"]);
      expect(turns).toEqual(["host: first", "host: second"]);
      // Each loop's Enter reached the terminal before the next loop's first key.
      expect(world.typed("builder-a")).toBe(
        `${pasteOf("host: first")}${ENTER}${pasteOf("host: second")}${ENTER}`,
      );
      expect(world.messaging.deliveryStatus(one.messageId)?.state).toBe("actuated");
      expect(world.messaging.deliveryStatus(two.messageId)?.state).toBe("actuated");
    });
  });
}

/** What duplicate sends and a daemon that stops mid-actuation must show over any outbox. */
export function defineRestartContract(daemons: DurabilityDaemons): void {
  describeEpisodeTargets(daemons);
  describeEpisodeRestart(daemons);
  describeMessagingDuplicateSends(daemons);
  describeMessagingAfterStopWhileWaiting(daemons);
  describeMessagingAfterStopOnLastLook(daemons);
  describeMessagingAfterStopOverlap(daemons);
}
