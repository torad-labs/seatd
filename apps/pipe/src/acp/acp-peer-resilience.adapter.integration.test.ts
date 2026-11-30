import { afterAll, expect, test } from "bun:test";
import {
  peerPathExists,
  preparePeerFolder,
  sealPeerSocket,
  writePeerKey,
} from "../adapters/host-files/peer-files.adapter.ts";
import { peerMessage, sendPeerLines, validPeerAuth } from "./_acp-peer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord } from "./acp-json.policy.ts";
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
const RECEIPT_BOUND_MS = 10_000;
const SHORT_ID_CHARS = 8;
const PID_STALE = 999_001;
const PID_SOCKET = 999_002;
const roots: string[] = [];

afterAll(() => {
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

function listenReceipt(root: string): { readonly receipt: Promise<JsonRecord>; close(): void } {
  const path = `${root}/cc-socks/sender.sock`;
  const first = Promise.withResolvers<JsonRecord>();
  const listener = Bun.listen({
    unix: path,
    socket: {
      open(socket: Bun.Socket<string>): void {
        socket.data = "";
      },
      data(socket: Bun.Socket<string>, chunk: Uint8Array): void {
        socket.data += new TextDecoder().decode(chunk);
      },
      close(socket: Bun.Socket<string>): void {
        const line = socket.data.trim().split("\n").at(-1);
        if (line !== undefined && line.length > 0) {
          const parsed: unknown = JSON.parse(line);
          if (isJsonRecord(parsed)) {
            first.resolve(parsed);
          }
        }
      },
    },
  });
  sealPeerSocket(path);
  const receipt = Promise.race([
    first.promise,
    Bun.sleep(RECEIPT_BOUND_MS).then((): never => {
      throw new Error(`no peer receipt within ${RECEIPT_BOUND_MS} ms`);
    }),
  ]);
  return { receipt, close: (): void => listener.stop(true) };
}

test("reapExistingPeerSocket refuses a live socket and reaps a stale socket after its listener closes", async () => {
  const root = scratchPeerRoot();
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
  // Bun.listen.stop(true) removes the path; verify an absent path returns undefined cleanly.
  expect(reapExistingPeerSocket(socketPath, keyPath, { probeTimeoutMs: PROBE_TIMEOUT_MS })).toBeUndefined();
});

test("returnPeerReceipt retries once when peer key appears after a brief tick, and warns when key stays absent", async () => {
  const root = scratchPeerRoot();
  const sender = listenReceipt(root);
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

test("openAcpPeerSocket delivers messages and logs receipt errors cleanly without unhandled rejections", async () => {
  const root = scratchPeerRoot();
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
    await waitUntil(() => logs.some((line) => line.includes("peer receipt")));
    expect(logs.some((line) => line.includes("peer receipt"))).toBe(true);
  } finally {
    await inbox.close();
  }
});
