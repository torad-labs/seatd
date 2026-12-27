import { expect, test } from "bun:test";
import { MAX_OBSERVER_QUEUE_FRAMES } from "@seatd/protocol/limits";
import type { ViewportInput } from "@seatd/protocol/viewport-input";
import {
  onlyEvent,
  outputChunk,
  type Peer,
  resizeAckOf,
  settled,
  stallTransport,
  utf8,
} from "./_connection-peer.ts";
import {
  canonicalOf,
  liveSeat,
  printed,
  startedWorld,
  typedInto,
  viewportPeer,
  type World,
} from "./_connection-world.ts";

const ORIGINAL = { cols: 80, rows: 24 };
const SHORT = { cols: 80, rows: 12 };
const SIBLING = { cols: 80, rows: 18 };
const STALLED_WRITES = 10_000;
const NEW_ORIGIN: ViewportInput = { col: 0, row: ORIGINAL.rows - SHORT.rows, mouseEncoding: "sgr" };

async function viewer(
  world: World,
  name: string,
  hasSibling: boolean,
): Promise<Awaited<ReturnType<typeof liveSeat>> & { peer: Peer }> {
  const live = await liveSeat(world, name);
  const { seat, process } = live;
  await printed(process, "\u001b[?1000;1006h\u001b[24;1Hcanonical row 24\u001b[24;80H");
  const { peer } = await viewportPeer(world, seat, { shouldRestoreInputModes: true });
  if (hasSibling) {
    peer.verb("watch", { seat, viewport: SIBLING, inputModes: true });
    await settled();
    peer.messages();
  }
  stallTransport(peer, STALLED_WRITES);
  return { ...live, peer };
}

for (const { verb, origin, canonical, hasOldRow } of [
  { verb: "resize", origin: { ...NEW_ORIGIN, row: 0 }, canonical: SHORT, hasOldRow: false },
  { verb: "watchResize", origin: NEW_ORIGIN, canonical: ORIGINAL, hasOldRow: true },
] as const) {
  test(`${verb} commits the new viewport before resync with or without a sibling`, async () => {
    const world = await startedWorld();
    try {
      const single = await viewer(world, "solo", false);
      const shared = await viewer(world, "siblings", true);
      const viewers = [single, shared];
      for (let turn = 0; turn <= MAX_OBSERVER_QUEUE_FRAMES; turn += 1) {
        const output = utf8(`\u001b[1;1Hturn ${turn}\u001b[24;80H`);
        single.process.emit(output);
        shared.process.emit(output);
        await settled();
      }
      for (const { seat, peer, process } of viewers) {
        expect(peer.unreadCount(), seat).toBe(0);
        peer.connection.transport.takeScript.length = 0;
        peer.verb(verb, { seat, viewport: true, ...SHORT });
        await settled();
        const messages = peer.messages();
        const ackIndex = messages.findIndex((message) => message.kind === "response");
        expect(ackIndex, seat).toBeGreaterThan(0);
        const ack = messages[ackIndex];
        if (ack?.kind !== "response") {
          throw new Error(`missing resize ack for ${seat}`);
        }
        expect(resizeAckOf(ack.response), seat).toEqual({ isViewport: true, ...SHORT });
        expect(onlyEvent(messages, 0), seat).toMatchObject({ viewportInput: { col: 0, row: 0 } });
        const accepted = messages.slice(ackIndex + 1);
        expect(accepted.length, seat).toBeGreaterThan(0);
        for (const [index] of accepted.entries()) {
          const paint = onlyEvent(accepted, index);
          expect(paint, seat).toMatchObject({
            kind: "output",
            viewportPaint: "complete",
            viewportInput: origin,
          });
          const chunk = outputChunk(paint);
          expect(chunk, seat).not.toContain("\u001b[24;1H");
          expect(chunk, seat).toContain("\u001b[12;1H");
          expect(chunk?.includes("canonical row 24"), seat).toBe(hasOldRow);
        }
        expect(canonicalOf(world, seat), seat).toEqual(canonical);
        expect(process.size, seat).toEqual(canonical);
        peer.verb("write", { seat, bytes: `ordinary input to ${seat}` });
      }
      await settled();
      expect(viewers.map(({ process }) => typedInto(process))).toEqual([
        "ordinary input to solo",
        "ordinary input to siblings",
      ]);
    } finally {
      await world.server.close();
    }
  });
}
