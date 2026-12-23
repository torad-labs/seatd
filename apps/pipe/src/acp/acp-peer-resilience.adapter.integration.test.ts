import { afterAll, expect, test } from "bun:test";
import {
  peerPathExists,
  preparePeerFolder,
  writePeerKey,
} from "../adapters/host-files/peer-files.adapter.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { peerMessage, receivePeerReceipt, sendPeerLines, validPeerAuth } from "./_acp-peer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { PeerWireMessage } from "./acp-peer.types.ts";
import { peerSocketHash, returnPeerReceipt } from "./acp-peer-return.adapter.ts";
import { openAcpPeerSocket } from "./acp-peer-socket.adapter.ts";
import { reapExistingPeerSocket } from "./acp-peer-stale.adapter.ts";

/*
 * Integration tests for peer socket & receipt resilience:
 * - `reapExistingPeerSocket` refuses a live socket and leaves an absent one alone;
 * - `returnPeerReceipt` retries once when a peer's key appears shortly after, and warns when no key is found;
 * - `openAcpPeerSocket` keeps delivering after a competing probe and logs receipt failures.
 */

const PROBE_TIMEOUT_MS = 100;
const KEY_DELAY_MS = 10;
const SHORT_ID_CHARS = 8;
const PID_SOCKET = 999_002;
const roots: string[] = [];

afterAll(() => {
  endOwned();
  const dirs = roots.splice(0);
  if (dirs.length > 0) {
    Bun.spawnSync(["rm", "-rf", ...dirs]);
  }
});

function scratchPeerRoot(): string {
  const root = `/tmp/acpp-res-${crypto.randomUUID().slice(0, SHORT_ID_CHARS)}`;
  roots.push(root);
  preparePeerFolder(root, { isRegistry: false });
  preparePeerFolder(`${root}/cc-socks`, { isRegistry: false });
  preparePeerFolder(`${root}/sessions`, { isRegistry: true });
  return root;
}

test("returnPeerReceipt retries once when peer key appears after a brief tick, and warns when key stays absent", async () => {
  const root = scratchPeerRoot();
  const sender = await receivePeerReceipt(root);
  const senderSock = `${root}/cc-socks/sender.sock`;
  const keyPath = `${root}/sessions/${process.pid}.${peerSocketHash(senderSock)}.key`;
  const logs: string[] = [];

  try {
    const delayedKey = setTimeout(() => {
      writePeerKey(keyPath, "late-secret-token");
    }, KEY_DELAY_MS);
    try {
      const sentWithRetry = await returnPeerReceipt(
        { kind: "message", id: "msg-retry", address: `uds:${senderSock}`, text: "hi" },
        {
          outcome: { status: "delivered" },
          socketPath: `${root}/cc-socks/self.sock`,
          parent: `${root}/cc-socks`,
          sessionsDirs: [`${root}/sessions`],
          log: (line: string): void => {
            logs.push(line);
          },
        },
      );
      expect(sentWithRetry).toBe(true);
      expect(await sender.receipt).toBeDefined();
      expect(logs).toEqual([]);
    } finally {
      clearTimeout(delayedKey);
    }

    await Bun.file(keyPath).delete();
    const sentMissingKey = await returnPeerReceipt(
      { kind: "message", id: "msg-nokey", address: `uds:${senderSock}`, text: "hi" },
      {
        outcome: { status: "delivered" },
        socketPath: `${root}/cc-socks/self.sock`,
        parent: `${root}/cc-socks`,
        sessionsDirs: [`${root}/sessions`],
        log: (line: string): void => {
          logs.push(line);
        },
      },
    );
    expect(sentMissingKey).toBe(true);
    expect(logs.some((line) => line.includes("peer key not found"))).toBe(true);
  } finally {
    sender.close();
  }
});

test("a live inbox survives a competing probe, delivers despite missing receipts, then withdraws", async () => {
  const root = scratchPeerRoot();
  const logs: string[] = [];
  const delivered: string[] = [];
  const inbox = await openAcpPeerSocket({
    runtimeDir: root,
    sessionsDir: `${root}/sessions`,
    pid: PID_SOCKET,
    onMessage: (message: PeerWireMessage) => {
      delivered.push(message.text);
      return Promise.resolve({ status: "delivered" });
    },
    log: (line: string): void => {
      logs.push(line);
    },
  });
  if (inbox === undefined) {
    throw new Error("no peer inbox");
  }
  const keyPath = `${root}/sessions/${PID_SOCKET}.${peerSocketHash(inbox.socketPath)}.key`;
  const probe = (): Promise<void> | undefined =>
    reapExistingPeerSocket(inbox.socketPath, keyPath, { probeTimeoutMs: PROBE_TIMEOUT_MS });
  try {
    const auth = await validPeerAuth(keyPath);
    await expect(probe()).rejects.toThrow("in use");
    expect(peerPathExists(inbox.socketPath)).toBe(true);
    expect(await validPeerAuth(keyPath)).toBe(auth);
    await sendPeerLines(inbox.socketPath, [auth, peerMessage(root, "m-no-listener", "hello"), ""]);
    await waitUntil(() => logs.some((line) => line.includes("peer receipt")));
    expect(delivered).toEqual(["hello"]);
    expect(logs.some((line) => line.includes("peer receipt"))).toBe(true);
  } finally {
    await inbox.close();
  }
  expect(probe()).toBeUndefined();
  expect(peerPathExists(keyPath)).toBe(false);
});
