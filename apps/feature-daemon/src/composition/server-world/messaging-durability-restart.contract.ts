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
    });
  });
}

function describeMessagingAfterStopWhileWaiting(daemons: DurabilityDaemons): void {
  describe("messaging after a daemon stopped mid-actuation", () => {
    test("a daemon that stops while a row waits for its seat's turn leaves it queued, and the next daemon pastes it once", async () => {
      const first = await daemons.boot();
      // An operator's closed loop holds builder-a's input when the daemon stops, and never ends in it.
      first.terminal("builder-a").holdEcho();
      startUnawaited(first.features.submit.submit(builderA, "the operator's own words"));
      await settle();
      const sent = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      startUnawaited(first.pump());
      await settle();
      expect(first.outbox.get(sent.messageId)?.state).toBe("queued");

      const second = await first.restart();
      await second.pump();
      expect(second.messaging.deliveryStatus(sent.messageId)?.state).toBe("actuated");
      expect(pastedUnder(first, second)).toEqual([
        { seat: builderA, text: "the operator's own words" },
        { seat: builderA, text: "host: ping" },
      ]);
    });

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
      expect(second.outbox.get(sent.messageId)?.state).toBe("confirmed");
      expect(pastedUnder(first, second)).toHaveLength(1);
    });
  });
}

function describeMessagingAfterStopOnLastLook(daemons: DurabilityDaemons): void {
  describe("messaging after a daemon stopped mid-actuation, settled by the transcript", () => {
    test("the next daemon confirms from the transcript when the paste had landed, and never pastes again", async () => {
      const first = await daemons.boot();
      const sent = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      first.terminal("builder-a").hidePastes();
      startUnawaited(first.pump());
      await settle();
      expect(first.outbox.get(sent.messageId)?.state).toBe("actuating");

      first.transcripts.append(builderA, "host: ping");
      const second = await first.restart();
      await second.pump();

      expect(second.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
      expect(pastedUnder(first, second)).toHaveLength(1);
    });

    test("when the text never reached the transcript, the row settles unverifiable at the deadline, still without a second paste", async () => {
      const first = await daemons.boot();
      const sent = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      first.terminal("builder-a").hidePastes();
      startUnawaited(first.pump());
      await settle();

      const second = await first.restart();
      await second.pump();
      expect(second.outbox.get(sent.messageId)?.state).toBe("actuated");

      second.clock.advance(PASTE_CONFIRM_WINDOW_MS);
      await second.pump();
      expect(second.messaging.deliveryStatus(sent.messageId)?.state).toBe("unverifiable");
      expect(pastedUnder(first, second)).toHaveLength(1);
    });

    test("on a seat whose provider keeps no transcript the row is unverifiable at once", async () => {
      const first = await daemons.boot();
      first.transcripts.markWithoutTranscript(builderA);
      const sent = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      first.terminal("builder-a").hidePastes();
      startUnawaited(first.pump());
      await settle();

      const second = await first.restart();
      await second.pump();
      expect(second.messaging.deliveryStatus(sent.messageId)?.state).toBe("unverifiable");
    });
  });
}

function describeMessagingAfterStopOverlap(daemons: DurabilityDaemons): void {
  describe("messaging after a daemon stopped mid-actuation, and pumps that overlap", () => {
    test("a transcript that cannot be read right after a good paste leaves the row actuated, then confirms", async () => {
      const world = await daemons.boot();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      world.transcripts.breakReads();
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");

      world.transcripts.repairReads();
      world.transcripts.append(builderA, "host: ping");
      await world.pump();
      expect(world.messaging.deliveryStatus(sent.messageId)?.state).toBe("confirmed");
    });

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
