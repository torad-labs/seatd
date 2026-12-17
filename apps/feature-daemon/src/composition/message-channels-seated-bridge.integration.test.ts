import { expect, test } from "bun:test";
import { inbox, registerPeerKey } from "#adapters/transcripts/_message-channel-files.ts";
import { seatNamed, withAsyncHome } from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { holdRollouts } from "#adapters/transcripts/_transcript-rollouts.ts";
import { hasNativePeerReceipt } from "#adapters/transcripts/peer-receipt.policy.ts";
import {
  buildBridgeScene,
  COLD_START_ADVANCE_MS,
  SEAT_TOKEN,
  SESSION,
  TOKEN_DIGITS,
} from "./_message-channel-bridge-scene.ts";

/*
 * A pipe seat on `seatd-pipe --acp` whose record names the peer socket the bridge serves for other senders. The
 * daemon's own message has one way to it, the seat's pipe input, where it carries the origin the daemon verified:
 * the socket the record names is a real one here, listening, and must hear nothing.
 */

const MESSAGE_ID_KEY = "msg_id";
const PEER_TOKEN = "b".repeat(TOKEN_DIGITS);
/** A message the research seat sends to the session the seat's process runs. */
const HELLO = { sender: "research", text: "research: hello", session: SESSION } as const;

/**
 * What a seated `seatd-pipe --acp` registers: its record, which names the peer socket it serves for other senders
 * (Splice's `splice peer`, a Claude Code session's own messaging), and the socket's key beside it.
 */
function seatedBridgeRecord(
  home: string,
  bridge: { readonly pid: number; readonly sessionId: string; readonly socketPath: string },
): Readonly<Record<string, unknown>> {
  registerPeerKey(`${home}/.claude/sessions`, {
    pid: bridge.pid,
    socketPath: bridge.socketPath,
    token: PEER_TOKEN,
  });
  return {
    sessionId: bridge.sessionId,
    bridge: "seatd-pipe",
    messagingSocketPath: bridge.socketPath,
    peerProtocol: 1,
  };
}

test("a seated bridge that names its peer socket still gets seatd's message over pipeInputs, with its verified origin, and never on the socket", async () => {
  await withAsyncHome(async (home) => {
    await using bridgeProc = await holdRollouts([]);
    const socketPath = `${home}/bridge.sock`;
    const socket = inbox(socketPath);
    const launcherGone = new AbortController();
    try {
      const scene = buildBridgeScene({
        home,
        seat: seatNamed("acp-seated"),
        process: bridgeProc.process,
        record: seatedBridgeRecord(home, {
          pid: bridgeProc.process.pid,
          sessionId: "sess-acp-seated",
          socketPath,
        }),
      });
      scene.clock.advance(COLD_START_ADVANCE_MS);
      const waitingAsk = scene.pipeInputs.take(scene.seat, {
        token: SEAT_TOKEN,
        written: undefined,
        connectionLost: launcherGone.signal,
      });

      const prepared = scene.channels.prepare(
        { recipient: scene.seat, messageId: "msg-seated-1", ...HELLO },
        0,
      );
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
      const taken = await waitingAsk;
      if (!taken.ok || taken.value === undefined) {
        throw new Error("expected launcher take to receive the pipeTurn line");
      }
      await scene.pipeInputs.take(scene.seat, {
        token: SEAT_TOKEN,
        written: taken.value.id,
        connectionLost: AbortSignal.abort(),
      });
      expect(await sending).toEqual({ kind: "sent" });

      const frame: unknown = JSON.parse(taken.value.line);
      expect(frame).toMatchObject({
        type: "user",
        origin: { kind: "peer", [MESSAGE_ID_KEY]: "msg-seated-1", verifiedPeerPid: scene.pid },
      });
      expect(hasNativePeerReceipt(frame, "msg-seated-1")).toBe(true);
      // One route took it: nothing was written to the socket the record names.
      expect(socket.frames).toEqual([]);
    } finally {
      launcherGone.abort();
      socket.server.stop(true);
    }
  });
});

test("a message the seated bridge's launcher hands back, its session clearing, is refused for a retry that it keeps holding", async () => {
  await withAsyncHome(async (home) => {
    await using bridgeProc = await holdRollouts([]);
    const socketPath = `${home}/bridge.sock`;
    const socket = inbox(socketPath);
    const launcherGone = new AbortController();
    try {
      const scene = buildBridgeScene({
        home,
        seat: seatNamed("acp-seated-clearing"),
        process: bridgeProc.process,
        record: seatedBridgeRecord(home, {
          pid: bridgeProc.process.pid,
          sessionId: "sess-acp-clearing",
          socketPath,
        }),
      });
      scene.clock.advance(COLD_START_ADVANCE_MS);
      const waitingAsk = scene.pipeInputs.take(scene.seat, {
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
      const taken = await waitingAsk;
      if (!taken.ok || taken.value === undefined) {
        throw new Error("expected launcher take to receive the pipeTurn line");
      }
      const why = "a /clear typed in the session runs first";
      await scene.pipeInputs.take(scene.seat, {
        token: SEAT_TOKEN,
        written: undefined,
        unwritten: taken.value.id,
        unwrittenReason: why,
        connectionLost: AbortSignal.abort(),
      });
      expect(await sending).toEqual({ kind: "refused", reason: why, retryable: true, isHandedBack: true });
      expect(socket.frames).toEqual([]);
    } finally {
      launcherGone.abort();
      socket.server.stop(true);
    }
  });
});

test("a seated bridge whose launcher is not asking is refused for a retry, and its socket is never the way round", async () => {
  await withAsyncHome(async (home) => {
    await using bridgeProc = await holdRollouts([]);
    const socketPath = `${home}/bridge.sock`;
    const socket = inbox(socketPath);
    try {
      const scene = buildBridgeScene({
        home,
        seat: seatNamed("acp-seated-quiet"),
        process: bridgeProc.process,
        record: seatedBridgeRecord(home, {
          pid: bridgeProc.process.pid,
          sessionId: "sess-acp-quiet",
          socketPath,
        }),
      });
      scene.clock.advance(COLD_START_ADVANCE_MS);
      expect(
        scene.channels.prepare({ recipient: scene.seat, messageId: "msg-quiet-1", ...HELLO }, 0),
      ).toEqual({
        kind: "refused",
        reason: "native inbox registration is missing, stale or ambiguous",
        retryable: true,
      });
      expect(socket.frames).toEqual([]);
    } finally {
      socket.server.stop(true);
    }
  });
});
