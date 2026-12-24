import { describe, expect, test } from "bun:test";
import {
  type DurabilityDaemons,
  FRAME_UNREADABLE,
  pastedUnder,
  WORLD_START_MS,
} from "./_durability-world.ts";
import { accepted, cycleFailures } from "./_messaging-world.ts";
import { startUnawaited } from "./_unawaited.ts";

const MODAL_HOLD_WINDOW_MS = 20_000;

function describeMessagingModalHold(daemons: DurabilityDaemons): void {
  describe("messaging modal hold", () => {
    test("opening one seat's modal queue releases it in order without moving the other seat's deadline", async () => {
      const world = await daemons.boot(["builder-a", "builder-b"]);
      world.terminal("builder-b").showModal();
      const blocked = accepted(world.messaging, { recipient: "builder-b", text: "ping" });
      world.terminal("builder-a").showModal();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "first" });

      await world.pump();
      expect(world.outbox.get(sent.messageId)?.state).toBe("actuating");
      expect(world.outbox.get(sent.messageId)?.heldAt).toBe(WORLD_START_MS);
      expect(world.pasted).toHaveLength(0);
      world.clock.advance(1);
      accepted(world.messaging, { recipient: "builder-a", text: "second" });
      await world.pump();
      expect(world.pasted).toHaveLength(0);
      world.terminal("builder-a").clearModal();
      await world.pump();
      expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
      expect(world.outbox.get(sent.messageId)?.heldAt).toBeUndefined();
      expect(world.pasted.map((paste) => paste.text)).toEqual(["host: first", "host: second"]);
      const elapsed = world.clock.now() - WORLD_START_MS;
      world.clock.advance(MODAL_HOLD_WINDOW_MS - elapsed - 1);
      await world.pump();
      expect(world.outbox.get(blocked.messageId)?.state).toBe("actuating");

      world.clock.advance(1);
      await world.pump();
      expect(world.outbox.get(blocked.messageId)?.state).toBe("failed");
      expect(world.outbox.get(blocked.messageId)?.failureReason).toBe("modal-held");
      expect(world.pasted.map((paste) => paste.text)).toEqual(["host: first", "host: second"]);
    });
  });
}

function describeMessagingModalHoldRestart(daemons: DurabilityDaemons): void {
  describe("messaging modal hold across a stopping daemon", () => {
    test("the 20 s window runs from the first hold and survives a restart", async () => {
      const first = await daemons.boot();
      first.terminal("builder-a").showModal();
      const sent = accepted(first.messaging, { recipient: "builder-a", text: "ping" });
      await first.pump();
      expect(first.outbox.get(sent.messageId)).toMatchObject({
        heldAt: WORLD_START_MS,
        holdReason: "modal-held",
      });

      const restarted = await first.restart({ afterMs: MODAL_HOLD_WINDOW_MS - 1 });
      restarted.terminal("builder-a").showModal();
      await restarted.pump();
      expect(restarted.outbox.get(sent.messageId)?.state).toBe("actuating");

      restarted.clock.advance(1);
      await restarted.pump();
      expect(restarted.outbox.get(sent.messageId)?.state).toBe("failed");
      expect(restarted.outbox.get(sent.messageId)?.failureReason).toBe("modal-held");
      expect(pastedUnder(first, restarted)).toEqual([]);
    });

    test("a daemon that is stopping starts no paste and stamps no hold, so the next daemon's modal hold gets its whole 20 s", async () => {
      const stopping = await daemons.boot();
      const sent = accepted(stopping.messaging, { recipient: "builder-a", text: "ping" });

      startUnawaited(stopping.features.daemon.quiesce());
      expect(stopping.features.daemon.state().kind).not.toBe("ready");
      await stopping.pump();
      expect(stopping.outbox.get(sent.messageId)?.state).toBe("queued");
      expect(stopping.outbox.get(sent.messageId)?.heldAt).toBeUndefined();
      expect(stopping.pasted).toHaveLength(0);

      const next = await stopping.restart({ afterMs: MODAL_HOLD_WINDOW_MS * 2 });
      next.terminal("builder-a").showModal();
      await next.pump();
      expect(next.outbox.get(sent.messageId)?.state).toBe("actuating");
      expect(next.outbox.get(sent.messageId)?.heldAt).toBe(next.clock.now());

      next.clock.advance(MODAL_HOLD_WINDOW_MS - 1);
      await next.pump();
      expect(next.outbox.get(sent.messageId)?.state).toBe("actuating");

      next.terminal("builder-a").clearModal();
      await next.pump();
      expect(next.outbox.get(sent.messageId)?.state).toBe("actuated");
      expect(next.pasted).toHaveLength(1);
    });
  });
}

function describeMessagingModalHoldOrder(daemons: DurabilityDaemons): void {
  describe("messaging modal hold and the seats it holds", () => {
    test("a modal holds an agent queue in order across restart but cannot delay rejection of a shell paste", async () => {
      const world = await daemons.boot();
      const shell = await world.seat("builder-b", { provider: "/bin/bash" });
      const clearShell = await world.seat("builder-c", { provider: "/bin/bash" });
      shell.showModal();
      world.terminal("builder-a").showModal();
      const first = accepted(world.messaging, { recipient: "builder-a", text: "first" });
      const unsafe = [shell, clearShell].map(({ seat }) => ({
        seat,
        messageId: accepted(world.messaging, { recipient: seat, text: "first" }).messageId,
      }));
      await world.pump();
      for (const { seat, messageId } of unsafe) {
        expect(world.outbox.get(messageId), seat).toMatchObject({
          state: "failed",
          failureReason: "shell seat: submit types and executes",
        });
        expect(world.typed(seat), seat).toBe("");
      }
      expect(world.pasted).toEqual([]);
      expect(world.outbox.get(first.messageId)).toMatchObject({ state: "actuating", heldAt: WORLD_START_MS });
      world.clock.advance(1);
      const second = accepted(world.messaging, { recipient: "builder-a", text: "second" });
      await world.pump();
      expect(world.outbox.get(first.messageId)?.heldAt).toBe(WORLD_START_MS);
      expect(world.outbox.get(second.messageId)?.state).toBe("queued");
      expect(world.pasted).toEqual([]);

      // The new daemon sees a clear screen and must put the held row ahead of the queued one.
      const restarted = await world.restart();
      await restarted.pump();
      expect(restarted.outbox.get(first.messageId)?.state).toBe("actuated");
      expect(restarted.outbox.get(first.messageId)?.heldAt).toBeUndefined();
      expect(pastedUnder(world, restarted).map((paste) => paste.text)).toEqual([
        "host: first",
        "host: second",
      ]);
    });
  });
}

function describeMessagingModalProbes(daemons: DurabilityDaemons): void {
  describe("messaging modal hold over a frame that cannot be read", () => {
    test("a frame that cannot be read holds the paste, every failed probe is reported, and the hold gives up as modal-probe-failed", async () => {
      const world = await daemons.boot();
      world.features.engines.breakFrameReads();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });

      expect(await cycleFailures(world.pump())).toEqual([FRAME_UNREADABLE]);
      expect(world.outbox.get(sent.messageId)?.state).toBe("actuating");
      expect(world.outbox.get(sent.messageId)?.heldAt).toBe(WORLD_START_MS);
      expect(world.pasted).toHaveLength(0);

      world.clock.advance(MODAL_HOLD_WINDOW_MS);
      expect(await cycleFailures(world.pump())).toEqual([FRAME_UNREADABLE]);
      expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
      expect(world.outbox.get(sent.messageId)?.failureReason).toBe("modal-probe-failed");
      expect(world.pasted).toHaveLength(0);
    });

    test("a failed probe upgraded to modal-held stays so through restart and later failures", async () => {
      const world = await daemons.boot();
      world.features.engines.breakFrameReads();
      const sent = accepted(world.messaging, { recipient: "builder-a", text: "ping" });
      expect(await cycleFailures(world.pump())).toEqual([FRAME_UNREADABLE]);

      world.features.engines.repairFrameReads();
      world.terminal("builder-a").showModal();
      world.clock.advance(1);
      expect(await cycleFailures(world.pump())).toEqual([]);

      expect(world.outbox.get(sent.messageId)).toMatchObject({
        heldAt: WORLD_START_MS,
        holdReason: "modal-held",
      });
      const restarted = await world.restart({ afterMs: MODAL_HOLD_WINDOW_MS - 1 });
      restarted.features.engines.breakFrameReads();
      expect(await cycleFailures(restarted.pump())).toEqual([FRAME_UNREADABLE]);
      expect(restarted.outbox.get(sent.messageId)?.failureReason).toBe("modal-held");
    });
  });
}

function describeMessagingModalWorkingLine(daemons: DurabilityDaemons): void {
  describe("messaging modal hold over a seat showing its working line", () => {
    test("dialog-shaped words hold new pastes only after the working line disappears", async () => {
      const world = await daemons.boot();
      world.terminal("builder-a").showWorking();
      world.terminal("builder-a").showModal();
      const first = accepted(world.messaging, { recipient: "builder-a", text: "first" });
      await world.pump();
      expect(world.outbox.get(first.messageId)?.state).toBe("actuated");
      expect(world.outbox.get(first.messageId)?.heldAt).toBeUndefined();
      expect(world.pasted).toHaveLength(1);
      world.clock.advance(1);
      const second = accepted(world.messaging, { recipient: "builder-a", text: "second" });
      world.terminal("builder-a").clearWorking();
      await world.pump();
      expect(world.outbox.get(second.messageId)?.state).toBe("actuating");
      expect(world.outbox.get(second.messageId)?.heldAt).toBeDefined();
      expect(world.pasted).toHaveLength(1);

      world.terminal("builder-a").clearModal();
      await world.pump();
      expect(world.outbox.get(second.messageId)?.state).toBe("actuated");
      expect(world.pasted).toHaveLength(2);
    });
  });
}

/** What the modal hold must show over any outbox. */
export function defineModalContract(daemons: DurabilityDaemons): void {
  describeMessagingModalHold(daemons);
  describeMessagingModalWorkingLine(daemons);
  describeMessagingModalHoldRestart(daemons);
  describeMessagingModalHoldOrder(daemons);
  describeMessagingModalProbes(daemons);
}
