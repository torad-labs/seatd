import { afterAll, expect, test } from "bun:test";
import { inboxKeyPath, peerFolder, peerMessage, sendPeerLines, validPeerAuth } from "./_acp-peer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { PeerDelivery, PeerWireMessage } from "./acp-peer.types.ts";
import { openAcpPeerInbox } from "./acp-peer-inbox.service.ts";
import { peerSocketHash } from "./acp-peer-return.adapter.ts";

/*
 * Where a peer message's sender is looked for when its receipt is sent back: besides the session folder this session
 * was given, the folder Claude Code itself keeps its sessions in under the home folder (`~/.claude/sessions`), so a
 * sender that registered there is sent its receipt with its own key and takes it, as one that was never found is not.
 */

const SENDER_TOKEN = "sender-token-1";
const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

/** A sender listening where its message says to answer, and the text it was sent. */
async function listeningSender(path: string): Promise<{ text(): string; close(): void }> {
  let received = "";
  const listener = Bun.listen({
    unix: path,
    socket: {
      data(_socket: Bun.Socket, chunk: Uint8Array): void {
        received += new TextDecoder().decode(chunk);
      },
    },
  });
  await Bun.$`chmod 0600 ${path}`.quiet();
  return { text: (): string => received, close: (): void => listener.stop(true) };
}

test("a receipt goes with the sender's key when the sender registered under the home folder's sessions", async () => {
  const root = await peerFolder();
  roots.push(root);
  const home = `${root}/home`;
  const failures: string[] = [];
  const inbox = await openAcpPeerInbox(
    Object.fromEntries([
      ["XDG_RUNTIME_DIR", root],
      ["HOME", home],
    ]),
    {
      pid: process.pid,
      sessionsDir: `${root}/sessions`,
      log: (): void => undefined,
      enqueue: (_message: PeerWireMessage, delivery: PeerDelivery): void => {
        const delivering = delivery.deliver(
          () => Promise.resolve(),
          () => true,
        );
        void delivering.then(
          () => undefined,
          (error: unknown): void => {
            failures.push(String(error));
          },
        );
      },
    },
  );
  if (inbox === undefined) {
    throw new Error("the peer inbox did not open");
  }
  const senderPath = `${root}/cc-socks/sender.sock`;
  const sender = await listeningSender(senderPath);
  try {
    const keyFile = `${home}/.claude/sessions/${process.pid}.${peerSocketHash(senderPath)}.key`;
    await Bun.write(keyFile, JSON.stringify({ peerToken: SENDER_TOKEN }));
    await Bun.$`chmod 0600 ${keyFile}`.quiet();
    const auth = await validPeerAuth(inboxKeyPath(root, process.pid, inbox.socketPath));
    await sendPeerLines(inbox.socketPath, [auth, peerMessage(root, "m1", "hello"), ""]);
    await waitUntil(() => sender.text().trim().split("\n").length >= 2, "the receipt");
    expect(JSON.parse(sender.text().split("\n")[0] ?? "")).toEqual({ type: "auth", token: SENDER_TOKEN });
    expect(failures).toEqual([]);
  } finally {
    sender.close();
    await inbox.close();
  }
});
