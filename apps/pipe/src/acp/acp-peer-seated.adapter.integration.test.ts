import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { peerMessage, receivePeerReceipt, sendPeerLines } from "./_acp-peer-scene.ts";
import {
  type Bridge,
  ended,
  occurrences,
  peerViewOf,
  replayedTo,
  SEAT_IDENTITY,
  SESSION,
  SIGNED_OUT_AGENT,
  startBridge,
  TOKEN_DIGITS,
} from "./_acp-peer-seated-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * A real `seatd-pipe --acp` that a seatd daemon seat holds, as its environment says, and a peer that knows nothing
 * of it but the session record it wrote: what Splice's `splice peer` and a Claude Code session's own messaging read
 * (`<config>/sessions/<pid>.json`, and the key beside it named for the socket). The cases are the receipts Splice's
 * peer inbox tests define (37-splice-bundled-seatd.md section 8), run where the daemon also reaches the session
 * through the seat's pipe input.
 */

const MODE_RANGE = 0o1000;
const OWNER_DIR_MODE = 0o700;
const OWNER_FILE_MODE = 0o600;
const PEER_TEXT = "the cache is stale";
/** Past the 32,768 bytes a peer's text may hold, inside the 65,536 a line may. */
const OVERSIZED_CHARS = 40_000;
const WRONG_TOKEN = "f".repeat(TOKEN_DIGITS);
/** Each case runs a real bridge and a scripted agent to its end, which the default per-test deadline does not cover. */
const SEATED_TEST_MS = 30_000;

const roots: string[] = [];
afterAll(async () => {
  endOwned();
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

function start(options: {
  readonly identity: readonly (readonly [string, string])[];
  readonly agent?: string;
  readonly peerSocket?: "on" | "off" | undefined;
}): Promise<Bridge> {
  return startBridge({
    ...options,
    trackRoot: (root: string): void => {
      roots.push(root);
    },
  });
}

async function modeOf(path: string): Promise<number> {
  return (await Bun.file(path).stat()).mode % MODE_RANGE;
}

test.each([
  // The seat's launcher passes `--peer-socket=on` when the daemon holding the seat advertises `pipe-peer-socket`,
  // so the socket a peer needs is in the record of both, and a daemonless session needs no launcher to say so.
  ["a daemon seat holds", SEAT_IDENTITY, "on" as const],
  ["no daemon holds", [], undefined],
])(
  "a session %s is found by its record alone, and a peer's message is delivered to agy once",
  async (_who, identity, peerSocket) => {
    const bridge = await start({ identity, peerSocket });
    try {
      const peer = await peerViewOf(bridge);
      expect(peer.record).toMatchObject({
        pid: bridge.child.pid,
        bridge: "seatd-pipe",
        sessionId: SESSION,
        peerProtocol: 1,
        pidDomain: expect.any(String),
        procStart: expect.any(String),
        version: expect.any(String),
      });
      // What keeps the socket this user's own with no SO_PEERCRED: the folder, the socket and the key.
      expect(await modeOf(peer.socketPath.slice(0, peer.socketPath.lastIndexOf("/")))).toBe(OWNER_DIR_MODE);
      expect(await modeOf(peer.socketPath)).toBe(OWNER_FILE_MODE);
      expect(await modeOf(peer.keyPath)).toBe(OWNER_FILE_MODE);

      const sender = await receivePeerReceipt(bridge.root, { ending: bridge.ending });
      try {
        await sendPeerLines(peer.socketPath, [
          peer.auth,
          peerMessage(bridge.root, "seated-m1", PEER_TEXT),
          "",
        ]);
        expect(await sender.receipt).toMatchObject({
          status: "delivered",
          ...wireObject([["orig_msg_id", "seated-m1"]]),
        });
      } finally {
        sender.close();
      }
      await waitUntil(() => bridge.said().includes('"state":"idle"'), "the peer's turn ending", {
        ending: bridge.ending,
      });
      expect(occurrences(await bridge.prompts(), PEER_TEXT)).toBe(1);
      const [replayed, ...others] = replayedTo(bridge.said());
      expect(others).toEqual([]);
      expect(recordField(replayed, "origin")).toMatchObject({
        kind: "peer",
        ...wireObject([["msg_id", "seated-m1"]]),
      });

      bridge.child.stdin.end();
      await bridge.child.exited;
      expect([peer.socketPath, peer.keyPath, bridge.recordPath].filter(peerPathExists)).toEqual([]);
    } finally {
      await ended(bridge);
    }
  },
  SEATED_TEST_MS,
);

test(
  "a seated session denies a peer with no key, a wrong key or a malformed one, and none reaches agy",
  async () => {
    const bridge = await start({ identity: SEAT_IDENTITY, peerSocket: "on" });
    try {
      const peer = await peerViewOf(bridge);
      const sender = await receivePeerReceipt(bridge.root, { ending: bridge.ending });
      try {
        const wrong = JSON.stringify({ type: "auth", token: WRONG_TOKEN });
        await sendPeerLines(peer.socketPath, [peerMessage(bridge.root, "no-key", PEER_TEXT), ""]);
        await sendPeerLines(peer.socketPath, [wrong, peerMessage(bridge.root, "wrong-key", PEER_TEXT), ""]);
        await sendPeerLines(peer.socketPath, [
          '{"type":"auth","token":12}',
          peerMessage(bridge.root, "malformed-key", PEER_TEXT),
          "",
        ]);
        const denied = { "no-key": "denied", "wrong-key": "denied", "malformed-key": "denied" };
        const answers = (): Record<string, unknown> =>
          Object.fromEntries(sender.received.map((receipt) => [receipt.orig_msg_id, receipt.status]));
        await waitUntil(
          () => Object.keys(answers()).length === Object.keys(denied).length,
          "a receipt for each refused peer",
          { ending: bridge.ending },
        );
        expect(answers()).toEqual(denied);
        // The right key still opens the same socket afterwards, and only its message is given.
        await sendPeerLines(peer.socketPath, [
          peer.auth,
          peerMessage(bridge.root, "right-key", "now it may"),
          "",
        ]);
        await waitUntil(() => "right-key" in answers(), "the receipt for the right key", {
          ending: bridge.ending,
        });
        expect(answers()).toEqual({ ...denied, "right-key": "delivered" });
      } finally {
        sender.close();
      }
      await waitUntil(() => bridge.said().includes('"state":"idle"'), "the accepted turn ending", {
        ending: bridge.ending,
      });
      const prompts = await bridge.prompts();
      expect(occurrences(prompts, PEER_TEXT)).toBe(0);
      expect(occurrences(prompts, "now it may")).toBe(1);
    } finally {
      await ended(bridge);
    }
  },
  SEATED_TEST_MS,
);

test(
  "a seated session refuses a peer's oversized text without giving it to agy",
  async () => {
    const bridge = await start({ identity: SEAT_IDENTITY, peerSocket: "on" });
    try {
      const peer = await peerViewOf(bridge);
      const sender = await receivePeerReceipt(bridge.root, { ending: bridge.ending });
      try {
        const oversized = peerMessage(bridge.root, "too-large", "x".repeat(OVERSIZED_CHARS));
        await sendPeerLines(peer.socketPath, [peer.auth, oversized, ""]);
        expect(await sender.receipt).toMatchObject({
          status: "refused",
          ...wireObject([["orig_msg_id", "too-large"]]),
        });
      } finally {
        sender.close();
      }
      expect(await bridge.prompts()).toBe("");
      expect(replayedTo(bridge.said())).toEqual([]);
    } finally {
      await ended(bridge);
    }
  },
  SEATED_TEST_MS,
);

test(
  "a seated session whose agy cannot open answers a peer dropped, never delivered",
  async () => {
    const bridge = await start({ identity: SEAT_IDENTITY, agent: SIGNED_OUT_AGENT, peerSocket: "on" });
    try {
      const peer = await peerViewOf(bridge);
      const sender = await receivePeerReceipt(bridge.root, { ending: bridge.ending });
      try {
        await sendPeerLines(peer.socketPath, [
          peer.auth,
          peerMessage(bridge.root, "signed-out", PEER_TEXT),
          "",
        ]);
        expect(await sender.receipt).toMatchObject({
          status: "dropped",
          ...wireObject([["orig_msg_id", "signed-out"]]),
        });
      } finally {
        sender.close();
      }
      expect(replayedTo(bridge.said())).toEqual([]);
    } finally {
      await ended(bridge);
    }
  },
  SEATED_TEST_MS,
);
