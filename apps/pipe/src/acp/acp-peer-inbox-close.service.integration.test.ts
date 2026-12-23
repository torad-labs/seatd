import { afterAll, expect, test } from "bun:test";
import { peerMessage, receivePeerReceipt, sendPeerLines } from "./_acp-peer-scene.ts";
import { holdNextMessages, startPeerSession, TURN_END } from "./_acp-peer-session-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * A peer message that is still waiting when its session's input ends, behind a turn that has not ended: its sender is
 * told at once that the session closed and the message was not delivered, and does not wait on a turn that may last
 * as long as it likes.
 */

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

test("a peer message waiting behind a running turn is answered dropped as soon as the session's input ends", async () => {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const world = await startPeerSession(process.pid, {
    firstPrompt: firstPrompt.promise,
    trackRoot: (root: string): void => {
      roots.push(root);
    },
  });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push({ type: "user", uuid: "local", message: { role: "user", content: "hold" } });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "prompt"));
    await holdNextMessages(world);
    await sendPeerLines(world.socketPath, [
      world.auth,
      peerMessage(world.root, "waiting", "behind the turn"),
      "",
    ]);
    await waitUntil(() => world.harness.transcriptLines.some((line) => line.includes("waiting")));
    world.stdin.end();
    expect(await sender.receipt).toMatchObject(
      wireObject([
        ["status", "dropped"],
        ["orig_msg_id", "waiting"],
        ["status_detail", "session closed"],
      ]),
    );
  } finally {
    sender.close();
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
});
