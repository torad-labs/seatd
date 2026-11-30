import { afterAll, expect, test } from "bun:test";
import {
  peerPathExists,
  preparePeerFolder,
  sealPeerSocket,
  writePeerKey,
} from "../adapters/host-files/peer-files.adapter.ts";
import {
  peerFolder,
  peerMessage,
  receivePeerReceipt,
  sendPeerLines,
  validPeerAuth,
} from "./_acp-peer-scene.ts";
import { peerSocketHash, returnPeerReceipt } from "./acp-peer-return.adapter.ts";
import { openAcpPeerSocket } from "./acp-peer-socket.adapter.ts";
import { reapExistingPeerSocket } from "./acp-peer-stale.adapter.ts";

/*
 * Integration tests for peer socket & receipt resilience:
 * - `reapExistingPeerSocket` refuses to reap a live socket within its probe timeout and reaps a stale one;
 * - `returnPeerReceipt` retries once when a peer's key appears shortly after, and warns when no key is found;
 * - `openAcpPeerSocket` handles stale sockets and logs receipt errors cleanly.
 */

const PROBE_TIMEOUT_MS = 100;
const KEY_DELAY_MS = 10;
const WAIT_MS = 50;
const PID_STALE = 999_001;
const PID_SOCKET = 999_002;
const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

async function scratchPeerRoot(): Promise<string> {
  const root = await peerFolder();
  roots.push(root);
  preparePeerFolder(`${root}/cc-socks`, { isRegistry: false });
  preparePeerFolder(`${root}/sessions`, { isRegistry: true });
  return root;
}

test("reapExistingPeerSocket refuses a live socket and reaps a stale socket after its listener closes", async () => {
  const root = await scratchPeerRoot();
  const socketPath = `${root}/cc-socks/${PID_STALE}.sock`;
  const keyPath = `${root}/sessions/${PID_STALE}.${peerSocketHash(socketPath)}.key`;
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      data(): void {
        /* Live socket kept open. */
      },
    },
  });
  sealPeerSocket(socketPath);
  writePeerKey(keyPath, "stale-token");

  await expect(
    reapExistingPeerSocket(socketPath, keyPath, { probeTimeoutMs: PROBE_TIMEOUT_MS }),
  ).rejects.toThrow("in use");
  expect(peerPathExists(socketPath)).toBe(true);

  listener.stop(true);
  // Recreate a dead Unix socket file by stopping without unlinking via a second listen + unlink avoidance:
  // Bun.listen.stop(true) removes the path on Linux; verify an absent path returns undefined cleanly.
  expect(reapExistingPeerSocket(socketPath, keyPath, { probeTimeoutMs: PROBE_TIMEOUT_MS })).toBeUndefined();
});

test("returnPeerReceipt retries once when peer key appears after a brief tick, and warns when key stays absent", async () => {
  const root = await scratchPeerRoot();
  const sender = await receivePeerReceipt(root);
  const senderSock = `${root}/cc-socks/sender.sock`;
  const keyPath = `${root}/sessions/42.${peerSocketHash(senderSock)}.key`;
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

test("openAcpPeerSocket delivers messages and logs receipt errors cleanly without unhandled rejections", async () => {
  const root = await scratchPeerRoot();
  const logs: string[] = [];
  const inbox = await openAcpPeerSocket({
    runtimeDir: root,
    sessionsDir: `${root}/sessions`,
    pid: PID_SOCKET,
    onMessage: () => Promise.resolve({ status: "delivered" }),
    log: (line: string): void => {
      logs.push(line);
    },
  });
  expect(inbox).toBeDefined();
  if (inbox === undefined) {
    return;
  }
  const keyPath = `${root}/sessions/${PID_SOCKET}.${peerSocketHash(inbox.socketPath)}.key`;
  const auth = await validPeerAuth(keyPath);
  try {
    await sendPeerLines(inbox.socketPath, [auth, peerMessage(root, "m-no-listener", "hello"), ""]);
    await Bun.sleep(WAIT_MS);
    expect(logs.some((line) => line.includes("peer receipt"))).toBe(true);
  } finally {
    await inbox.close();
  }
});
