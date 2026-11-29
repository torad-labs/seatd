import { expect, test } from "bun:test";
import { MAX_OBSERVER_QUEUE_FRAMES } from "@seatd/protocol/limits";
import type { InboundMessage } from "@seatd/protocol/messages.types";
import type { ViewportInput } from "@seatd/protocol/viewport-input";
import { onlyEvent, outputChunk, resizeAckOf, settled, stallTransport } from "./_connection-peer.ts";
import {
  canonicalOf,
  liveSeat,
  printed,
  startedWorld,
  typedInto,
  viewportPeer,
} from "./_connection-world.ts";

const ORIGINAL = { cols: 80, rows: 24 };
const SHORT = { cols: 80, rows: 12 };
const SIBLING = { cols: 80, rows: 18 };
const STALLED_WRITES = 10_000;
const NEW_ORIGIN: ViewportInput = { col: 0, row: ORIGINAL.rows - SHORT.rows, mouseEncoding: "sgr" };

function resizeReplyIndex(messages: readonly InboundMessage[]): number {
  return messages.findIndex((message) => message.kind === "response");
}

for (const { verb, origin, canonical, hasOldRow } of [
  { verb: "resize", origin: { ...NEW_ORIGIN, row: 0 }, canonical: SHORT, hasOldRow: false },
  { verb: "watchResize", origin: NEW_ORIGIN, canonical: ORIGINAL, hasOldRow: true },
] as const) {
  for (const hasSibling of [false, true]) {
    test(`${verb} commits all viewport geometries before an armed resync can drain (sibling=${hasSibling})`, async () => {
      const world = await startedWorld();
      try {
        const { seat, process } = await liveSeat(world, "resize-resync");
        await printed(process, "\u001b[?1000;1006h\u001b[24;1Hcanonical row 24\u001b[24;80H");
        const { peer } = await viewportPeer(world, seat, { shouldRestoreInputModes: true });
        if (hasSibling) {
          peer.verb("watch", { seat, viewport: SIBLING, inputModes: true });
          await settled();
          peer.messages();
        }
        stallTransport(peer, STALLED_WRITES);
        // Whole paints stay queued when observer capacity is reached; the next revision arms resync.
        for (let turn = 0; turn <= MAX_OBSERVER_QUEUE_FRAMES; turn += 1) {
          await printed(process, `\u001b[1;1Hturn ${turn}\u001b[24;80H`);
        }
        expect(peer.unreadCount()).toBe(0);
        // Let this request's acknowledgement flush relieve backpressure, without a prior drain edge.
        peer.connection.transport.takeScript.length = 0;
        peer.verb(verb, { seat, viewport: true, ...SHORT });
        await settled();
        const messages = peer.messages();
        const ackIndex = resizeReplyIndex(messages);
        expect(ackIndex).toBeGreaterThan(0);
        const ack = messages[ackIndex];
        if (ack?.kind !== "response") {
          throw new Error("the resize acknowledgement did not arrive");
        }
        expect(resizeAckOf(ack.response)).toEqual({ isViewport: true, ...SHORT });
        const older = messages.slice(0, ackIndex);
        expect(older.length).toBeGreaterThan(0);
        expect(onlyEvent(older, 0)).toMatchObject({ viewportInput: { col: 0, row: 0 } });
        const accepted = messages.slice(ackIndex + 1);
        expect(accepted.length).toBeGreaterThan(0);
        for (let index = 0; index < accepted.length; index += 1) {
          const paint = onlyEvent(accepted, index);
          expect(paint).toMatchObject({
            kind: "output",
            viewportPaint: "complete",
            viewportInput: origin,
          });
          const chunk = outputChunk(paint);
          expect(chunk).not.toContain("\u001b[24;1H");
          expect(chunk).toContain("\u001b[12;1H");
          expect(chunk?.includes("canonical row 24")).toBe(hasOldRow);
        }
        expect(canonicalOf(world, seat)).toEqual(canonical);
        expect(process.size).toEqual(canonical);
        peer.verb("write", { seat, bytes: "ordinary input remains live" });
        await settled();
        expect(typedInto(process)).toBe("ordinary input remains live");
      } finally {
        await world.server.close();
      }
    });
  }
}
