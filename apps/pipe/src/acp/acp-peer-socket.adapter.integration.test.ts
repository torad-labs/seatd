import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { endOwned, ownChild } from "./_acp-owned-processes.ts";
import {
  inboxKeyPath,
  peerFolder,
  peerMessage,
  receivePeerReceipt,
  sendPeerLines,
  validPeerAuth,
} from "./_acp-peer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import type { PeerWireMessage } from "./acp-peer.types.ts";
import { openAcpPeerInbox } from "./acp-peer-inbox.service.ts";
import { openAcpPeerSocket } from "./acp-peer-socket.adapter.ts";

const roots: string[] = [];
const PID = 23_456;
const MODE_RANGE = 0o1000;
const OWNER_DIR_MODE = 0o700;
const OWNER_FILE_MODE = 0o600;
const TOKEN_CHARS = 32;
const OVERSIZED_UTF8_COUNT = 16_385;

afterAll(async () => {
  endOwned();
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

async function scene(): Promise<{
  readonly root: string;
  readonly path: string;
  readonly messages: PeerWireMessage[];
  open(): ReturnType<typeof openAcpPeerSocket>;
}> {
  const root = await peerFolder();
  roots.push(root);
  const messages: PeerWireMessage[] = [];
  return {
    root,
    path: `${root}/cc-socks/${PID}.sock`,
    messages,
    open: () =>
      openAcpPeerSocket({
        runtimeDir: root,
        sessionsDir: `${root}/sessions`,
        pid: PID,
        onMessage: (message: PeerWireMessage) => {
          messages.push(message);
          return Promise.resolve({ status: "delivered" });
        },
        log: (): void => undefined,
      }),
  };
}

test("creates the socket parent owner-only (0700)", async () => {
  const world = await scene();
  const inbox = await world.open();
  expect(inbox).toBeDefined();
  try {
    expect((await Bun.file(`${world.root}/cc-socks`).stat()).mode % MODE_RANGE).toBe(OWNER_DIR_MODE);
  } finally {
    await inbox?.close();
  }
});

test("seals the bound socket owner-only (0600)", async () => {
  const world = await scene();
  const inbox = await world.open();
  expect(inbox).toBeDefined();
  try {
    expect((await Bun.file(world.path).stat()).mode % MODE_RANGE).toBe(OWNER_FILE_MODE);
  } finally {
    await inbox?.close();
  }
});

test("requires the right opening key; missing, malformed, and wrong-length keys never enqueue", async () => {
  const world = await scene();
  const inbox = await world.open();
  expect(inbox).toBeDefined();
  const sender = await receivePeerReceipt(world.root);
  try {
    const auth = await validPeerAuth(inboxKeyPath(world.root, PID, world.path));
    const message = peerMessage(world.root, "m1", "hello");
    await sendPeerLines(world.path, [message, auth, message, ""]);
    expect(await sender.receipt).toMatchObject({ status: "denied", ...wireObject([["orig_msg_id", "m1"]]) });
    await sendPeerLines(world.path, ['{"type":"auth","token":12}', message, ""]);
    await sendPeerLines(world.path, ['{"type":"auth","token":"x"}', message, ""]);
    const wrongKey = JSON.stringify({ type: "auth", token: "x".repeat(TOKEN_CHARS) });
    await sendPeerLines(world.path, [wrongKey, message, ""]);
    await sendPeerLines(world.path, [auth, message]); // EOF terminates the last frame.
    await sendPeerLines(world.path, [auth, message, ""]);
    await waitUntil(() => world.messages.length >= 2);
    expect(world.messages.map((accepted) => accepted.text)).toEqual(["hello", "hello"]);
  } finally {
    sender.close();
    await inbox?.close();
  }
});

test("refuses a symlink at the key file and leaves its target untouched", async () => {
  const world = await scene();
  const target = `${world.root}/untouched`;
  const key = inboxKeyPath(world.root, PID, world.path);
  await Bun.write(target, "untouched");
  await Bun.$`/bin/mkdir -m 0700 ${world.root}/sessions; ln -s ${target} ${key}`.quiet();
  expect(await world.open()).toBeUndefined();
  expect(await Bun.file(target).text()).toBe("untouched");
  expect(peerPathExists(world.path)).toBe(false);
});

test("refuses a symlink at the socket parent even when its target is private", async () => {
  const world = await scene();
  const other = `${world.root}/other`;
  await Bun.$`/bin/mkdir -m 0700 ${other}; ln -s ${other} ${world.root}/cc-socks`.quiet();
  expect(await world.open()).toBeUndefined();
  expect(peerPathExists(`${other}/${PID}.sock`)).toBe(false);
});

test("unlinks the generated private key and socket on close, including repeated closes", async () => {
  const world = await scene();
  const inbox = await world.open();
  expect(inbox).toBeDefined();
  const key = inboxKeyPath(world.root, PID, world.path);
  expect((await Bun.file(key).stat()).mode % MODE_RANGE).toBe(OWNER_FILE_MODE);
  await Promise.all([inbox?.close(), inbox?.close()]);
  expect(await Bun.file(key).exists()).toBe(false);
  expect(peerPathExists(world.path)).toBe(false);
});

test("refuses oversized text with a versioned receipt, without queueing it", async () => {
  const world = await scene();
  const inbox = await world.open();
  expect(inbox).toBeDefined();
  const sender = await receivePeerReceipt(world.root);
  try {
    const auth = await validPeerAuth(inboxKeyPath(world.root, PID, world.path));
    await sendPeerLines(world.path, [
      auth,
      peerMessage(world.root, "large", "é".repeat(OVERSIZED_UTF8_COUNT)),
      "",
    ]);
    expect(await sender.receipt).toMatchObject({
      msgV: 1,
      type: "control",
      action: "peer_message_status",
      status: "refused",
      ...wireObject([
        ["orig_msg_id", "large"],
        ["status_detail", "too large"],
      ]),
      from: `uds:${world.path}`,
    });
    expect(world.messages).toEqual([]);
  } finally {
    sender.close();
    await inbox?.close();
  }
});

test("leaves Splice’s outbound credentials untouched and mints a separate inbox key", async () => {
  const world = await scene();
  const keyFile = `${world.root}/outbound.key`;
  await Bun.write(keyFile, "outbound fixture");
  const inbox = await openAcpPeerInbox(
    Object.fromEntries([
      ["XDG_RUNTIME_DIR", world.root],
      ["SPLICE_PEER_NAME", "hook-peer"],
      ["SPLICE_PEER_KEY_FILE", keyFile],
    ]),
    {
      pid: PID,
      sessionsDir: `${world.root}/sessions`,
      enqueue: (): void => {
        /* No frame needed to check the launch identity. */
      },
      log: (): void => undefined,
    },
  );
  try {
    expect(inbox?.socketPath).toBe(world.path);
    expect(await validPeerAuth(inboxKeyPath(world.root, PID, world.path))).not.toContain("outbound fixture");
  } finally {
    await inbox?.close();
  }
  expect(await Bun.file(keyFile).text()).toBe("outbound fixture");
});

const IDLE_CONNECTIONS = 4;
const BURST_SIZE = 12;

test("twelve concurrent senders all receive delivered despite four silent connections", async () => {
  const world = await scene();
  const inbox = await world.open();
  const sender = await receivePeerReceipt(world.root);
  const idle: Bun.Socket[] = [];
  try {
    const auth = await validPeerAuth(inboxKeyPath(world.root, PID, world.path));
    for (let index = 0; index < IDLE_CONNECTIONS; index += 1) {
      idle.push(
        await Bun.connect({
          unix: world.path,
          socket: {
            data(): void {
              /* Stay connected without authenticating. */
            },
          },
        }),
      );
    }
    const ids = Array.from({ length: BURST_SIZE }, (_unused, index) => `burst-${index}`);
    await Promise.all(
      ids.map((id) => sendPeerLines(world.path, [auth, peerMessage(world.root, id, "hello"), ""])),
    );
    await waitUntil(() => sender.received.length === BURST_SIZE);
    expect(sender.received.map((receipt) => receipt.status)).toEqual(ids.map(() => "delivered"));
    expect(new Set(sender.received.map((receipt) => stringField(receipt, "orig_msg_id")))).toEqual(
      new Set(ids),
    );
    expect(world.messages).toHaveLength(BURST_SIZE);
  } finally {
    for (const socket of idle) {
      socket.end();
    }
    sender.close();
    await inbox?.close();
  }
});

const HOLD_SOCKET = 'Bun.listen({unix:Bun.argv.at(-1),socket:{data(){}}});console.log("ready")';

async function leaveStaleSocket(path: string): Promise<void> {
  const child = Bun.spawn({ cmd: [process.execPath, "-e", HOLD_SOCKET, path], stdout: "pipe" });
  const end = ownChild(child);
  const reader = child.stdout.getReader();
  try {
    if (new TextDecoder().decode((await reader.read()).value).trim() !== "ready") {
      throw new Error("fixture did not bind its socket");
    }
  } finally {
    reader.releaseLock();
    end();
    await child.exited;
  }
}

test.each(["stale socket", "orphan key"])(
  "rotates the key for a reused PID after discovering: %s",
  async (residue) => {
    const world = await scene();
    await Bun.$`/bin/mkdir -m 0700 ${world.root}/cc-socks ${world.root}/sessions`.quiet();
    const key = inboxKeyPath(world.root, PID, world.path);
    await Bun.write(key, '{"peerToken":"old"}');
    await Bun.$`chmod 0600 ${key}`.quiet();
    if (residue === "stale socket") {
      await leaveStaleSocket(world.path);
    }
    expect(peerPathExists(world.path)).toBe(residue === "stale socket");
    const inbox = await world.open();
    try {
      expect(inbox?.socketPath).toBe(world.path);
      const auth = await validPeerAuth(key);
      expect(auth).not.toContain('"old"');
      const sender = await receivePeerReceipt(world.root);
      try {
        await sendPeerLines(world.path, [auth, peerMessage(world.root, "recovered", "hello"), ""]);
        expect((await sender.receipt).status).toBe("delivered");
      } finally {
        sender.close();
      }
    } finally {
      await inbox?.close();
    }
  },
);

test("refuses a live socket or a non-socket without replacing either", async () => {
  const world = await scene();
  const inbox = await world.open();
  try {
    expect(inbox).toBeDefined();
    expect(await world.open()).toBeUndefined();
    const auth = await validPeerAuth(inboxKeyPath(world.root, PID, world.path));
    const sender = await receivePeerReceipt(world.root);
    try {
      await sendPeerLines(world.path, [auth, peerMessage(world.root, "still-live", "hello"), ""]);
      expect((await sender.receipt).status).toBe("delivered");
    } finally {
      sender.close();
    }
  } finally {
    await inbox?.close();
  }
  await Bun.write(world.path, "not a socket");
  expect(await world.open()).toBeUndefined();
  expect(await Bun.file(world.path).text()).toBe("not a socket");
});
