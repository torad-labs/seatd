import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  attachAckOf,
  joinedOutput,
  leadingResponse,
  onlyEvent,
  outputChunk,
  settled,
  untilUnread,
} from "./_connection-peer.ts";
import { hostPeer, liveSeat, printed, startedWorld } from "./_connection-world.ts";

const CSI = "\u001b[";
const REPLAY_EVICTING_CHUNKS = 40;
const REPLAY_CHUNK_BYTES = 1000;
const REPLAY_CHUNK = "x".repeat(REPLAY_CHUNK_BYTES);
const SYNC_DEADLINE_MS = 150;

test.each([undefined, false])(
  "raw attach inputModes=%s preserves original replay before its whole paint",
  async (inputModes) => {
    const world = await startedWorld();
    try {
      const { seat, process } = await liveSeat(world, "legacy-raw");
      const original = `${CSI}?1;1000;1004;1006;2004h\u001b=retained`;
      await printed(process, original);
      const peer = await hostPeer(world);
      let args: JsonObject = { seat };
      if (inputModes !== undefined) {
        args = { ...args, inputModes };
      }
      peer.verb("attach", args);
      await untilUnread(peer, 2);
      await settled();
      const output = joinedOutput(peer.messages().slice(1));
      expect(output).toStartWith(original);
      expect(output).toContain(`${CSI}24;1H`);
    } finally {
      await world.server.close();
    }
  },
);

test.each([
  { verb: "attach", inputModes: undefined },
  { verb: "attach", inputModes: false },
  { verb: "watch", inputModes: undefined },
  { verb: "watch", inputModes: false },
] as const)(
  "legacy $verb inputModes=$inputModes paints visual state and bracketed paste only",
  async (request) => {
    const world = await startedWorld();
    try {
      const { seat, process } = await liveSeat(world, "legacy-viewport");
      await printed(process, `${CSI}?1;1000;1004;1006;2004h\u001b=visible`);
      const peer = await hostPeer(world);
      let args: JsonObject = { seat, viewport: { cols: 80, rows: 24 } };
      if (request.inputModes !== undefined) {
        args = { ...args, inputModes: request.inputModes };
      }
      peer.verb(request.verb, args);
      await untilUnread(peer, 2);
      await settled();
      const bytes = joinedOutput(peer.messages().slice(1));
      expect(bytes).toContain("visible");
      expect(bytes).toContain(`${CSI}?2004h`);
      for (const generated of [
        "\u0018",
        `${CSI}?1h`,
        `${CSI}?1000l`,
        `${CSI}?1004h`,
        `${CSI}?1006h`,
        "\u001b=",
      ]) {
        expect(bytes).not.toContain(generated);
      }
    } finally {
      await world.server.close();
    }
  },
);

test("a held synchronized update keeps newer replay modes without injecting output at its deadline", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "sync-modes");
    await printed(process, `${CSI}?2026h`);
    await printed(process, `${CSI}?1h`);
    const peer = await hostPeer(world);
    peer.verb("attach", { seat, inputModes: true });
    await untilUnread(peer, 2);
    await settled();
    const messages = peer.messages();
    expect(outputChunk(onlyEvent(messages, 1))?.startsWith("\u0018")).toBe(true);
    expect(outputChunk(onlyEvent(messages, messages.length - 1))).toBe(`${CSI}?1h`);
    world.clock.advance(SYNC_DEADLINE_MS);
    world.clock.runDeferred();
    await settled();
    expect(peer.unreadCount()).toBe(0);
    expect(process.written).toHaveLength(0);
    await printed(process, "after-flush");
    expect(joinedOutput(peer.messages())).toBe("after-flush");
  } finally {
    await world.server.close();
  }
});

test("mode-only viewport changes update the paint digest without changing canonical or PTY geometry", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "viewport-modes");
    const size = { ...process.size };
    const before = world.features.screens.paint(seat, size);
    const frame = world.features.screens.readFrame(seat);
    await printed(process, `${CSI}?1;1000;1004;1006;2004h\u001b=`);
    const after = world.features.screens.paint(seat, size);
    if (!(before.ok && after.ok)) {
      throw new Error("missing viewport paint");
    }
    expect(after.value.digest).not.toBe(before.value.digest);
    expect(after.value.bytes).toContain(`${CSI}?1h`);
    expect(after.value.bytes).toContain(`${CSI}?1000h`);
    expect(after.value.bytes).toContain("\u001b=");
    expect(world.features.screens.readFrame(seat)).toEqual(frame);
    expect(world.features.screens.sizeOf(seat)).toEqual(size);
    expect(process.size).toEqual(size);
  } finally {
    await world.server.close();
  }
});

test("seeds evicted input modes before retained replay without writing mode state into the PTY", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "mode-probe");
    await printed(process, `${CSI}?1;1000;1006;1004;2004h\u001b=`);
    for (let index = 0; index < REPLAY_EVICTING_CHUNKS; index += 1) {
      await printed(process, REPLAY_CHUNK);
    }
    const peer = await hostPeer(world);
    peer.verb("attach", { seat, inputModes: true });
    await untilUnread(peer, 2);
    await settled();
    const messages = peer.messages();
    expect(attachAckOf(leadingResponse(messages, "raw attach ack")).seat).toBe(seat);
    const replay = joinedOutput(messages.slice(1));
    expect(replay).toContain(REPLAY_CHUNK);
    expect(replay).toContain(`${CSI}24;1H`);
    const checkpoint = outputChunk(onlyEvent(messages, 1));
    expect(checkpoint).toContain(`${CSI}?1h`);
    // The seat's own mouse tracking and encoding, so the terminal reports the mouse as it asked.
    expect(checkpoint).toContain(`${CSI}?1000h`);
    expect(checkpoint).toContain(`${CSI}?1006h`);
    expect(checkpoint).not.toContain(`${CSI}?1007h`);
    expect(checkpoint).toContain(`${CSI}?1004h`);
    expect(checkpoint).toContain(`${CSI}?2004h`);
    expect(checkpoint).toContain("\u001b=");
    expect(process.written).toHaveLength(0);
    await printed(process, "live-output");
    expect(joinedOutput(peer.messages())).toBe("live-output");
  } finally {
    await world.server.close();
  }
});
