import { expect, test } from "bun:test";
import { inbox, registerPeerKey } from "#adapters/transcripts/_message-channel-files.ts";
import { withAsyncHome } from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { holdRollouts } from "#adapters/transcripts/_transcript-rollouts.ts";
import { hasNativePeerReceipt } from "#adapters/transcripts/peer-receipt.policy.ts";
import { takeLine } from "#features/seats/_pipe-take.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import {
  buildBridgeScene,
  COLD_START_ADVANCE_MS,
  HELLO,
  SEAT_TOKEN,
  TOKEN_DIGITS,
} from "./_message-channel-bridge-scene.ts";
import { lineIn } from "./_pipe-inbox-rig.ts";

/*
 * A pipe seat on `seatd-pipe --agy` whose record names the peer socket the bridge serves for other senders. The
 * daemon's own message has one way to it, the seat's pipe input, where it carries the origin the daemon verified:
 * the socket the record names is a real one here, listening, and must hear nothing.
 */

const MESSAGE_ID_KEY = "msg_id";
const PEER_TOKEN = "b".repeat(TOKEN_DIGITS);

/**
 * What a seated `seatd-pipe --agy` registers: its record, which names the peer socket it serves for other senders
 * (Splice's `splice peer`, a Claude Code session's own messaging), and the socket's key beside it.
 */
function seatedBridgeScene(
  home: string,
  process: Parameters<typeof buildBridgeScene>[0]["process"],
  socketPath: string,
): ReturnType<typeof buildBridgeScene> {
  registerPeerKey(`${home}/.claude/sessions`, { pid: process.pid, socketPath, token: PEER_TOKEN });
  return buildBridgeScene({
    home,
    seat: seatNamed("acp-seated"),
    process,
    record: {
      sessionId: "sess-acp-seated",
      bridge: "seatd-pipe",
      messagingSocketPath: socketPath,
      peerProtocol: 1,
    },
  });
}

test("a seated bridge that names its peer socket still gets seatd's message over pipeInputs, with its verified origin, and never on the socket", async () => {
  await withAsyncHome(async (home) => {
    await using bridgeProc = await holdRollouts([]);
    const socketPath = `${home}/bridge.sock`;
    const socket = inbox(socketPath);
    const launcherGone = new AbortController();
    try {
      const scene = seatedBridgeScene(home, bridgeProc.process, socketPath);
      scene.clock.advance(COLD_START_ADVANCE_MS);
      const messageId = "msg-seated-1";
      const message = { recipient: scene.seat, messageId, ...HELLO };
      // Advertising a socket never authorizes bypassing the launcher, even when it isn't asking.
      expect(scene.channels.prepare(message, 0)).toEqual({
        kind: "waits",
        wait: "launcher-not-asking",
        reason: expect.stringContaining("has never asked for input"),
      });
      expect(socket.frames).toEqual([]);

      const waitingAsk = takeLine(scene.pipeInputs, {
        seat: scene.seat,
        token: SEAT_TOKEN,
        written: undefined,
        connectionLost: launcherGone.signal,
      });

      const prepared = scene.channels.prepare(message, 0);
      if (prepared.kind !== "ready") {
        throw new Error(`expected ready, got ${prepared.kind}`);
      }
      expect(prepared.target).toEqual({ sessionId: "sess-acp-seated" });
      const sending = prepared.send();
      const route = await Promise.race([
        waitingAsk.then((): string => "pipe input"),
        socket.received.then((): string => "peer socket"),
      ]);
      expect(route).toBe("pipe input");
      const taken = lineIn(await waitingAsk);
      await takeLine(scene.pipeInputs, {
        seat: scene.seat,
        token: SEAT_TOKEN,
        written: taken.id,
        connectionLost: AbortSignal.abort(),
      });
      expect(await sending).toEqual({ kind: "sent" });

      const frame: unknown = JSON.parse(taken.line);
      expect(frame).toMatchObject({
        type: "user",
        origin: { kind: "peer", [MESSAGE_ID_KEY]: messageId, verifiedPeerPid: scene.pid },
      });
      expect(hasNativePeerReceipt(frame, messageId)).toBe(true);
      // One route took it: nothing was written to the socket the record names.
      expect(socket.frames).toEqual([]);
    } finally {
      launcherGone.abort();
      socket.server.stop(true);
    }
  });
});

test("a message the seated bridge's launcher hands back, its session clearing, waits for that launcher", async () => {
  await withAsyncHome(async (home) => {
    await using bridgeProc = await holdRollouts([]);
    const socketPath = `${home}/bridge.sock`;
    const socket = inbox(socketPath);
    const launcherGone = new AbortController();
    try {
      const scene = seatedBridgeScene(home, bridgeProc.process, socketPath);
      scene.clock.advance(COLD_START_ADVANCE_MS);
      const waitingAsk = takeLine(scene.pipeInputs, {
        seat: scene.seat,
        token: SEAT_TOKEN,
        written: undefined,
        connectionLost: launcherGone.signal,
      });
      const prepared = scene.channels.prepare(
        { recipient: scene.seat, messageId: "msg-clearing-1", ...HELLO },
        0,
      );
      if (prepared.kind !== "ready") {
        throw new Error(`expected ready, got ${prepared.kind}`);
      }
      const sending = prepared.send();
      const taken = lineIn(await waitingAsk);
      const why = "a /clear typed in the session runs first";
      await takeLine(scene.pipeInputs, {
        seat: scene.seat,
        token: SEAT_TOKEN,
        written: undefined,
        unwritten: taken.id,
        unwrittenReason: why,
        connectionLost: AbortSignal.abort(),
      });
      expect(await sending).toEqual({ kind: "waits", wait: "launcher-busy", reason: why });
      expect(socket.frames).toEqual([]);
    } finally {
      launcherGone.abort();
      socket.server.stop(true);
    }
  });
});
