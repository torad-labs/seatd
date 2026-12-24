import { afterAll, expect, test } from "bun:test";
import { peerMessage, receivePeerReceipt, sendPeerLines } from "./_acp-peer-scene.ts";
import { startPeerSession } from "./_acp-peer-session-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";

/* A peer's message whose sender was told that it was delivered reaches `agy`, though the first `agy` is lost. */

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

test("a peer message agy was lost before it was given is given to the agy opened in its place", async () => {
  const world = await startPeerSession(process.pid, {
    firstPrompt: Promise.resolve({ kind: "ended", isUngiven: true } as const),
    trackRoot: (root: string): void => {
      roots.push(root);
    },
  });
  const sender = await receivePeerReceipt(world.root);
  const results = (): readonly JsonRecord[] => world.harness.emitted.filter((line) => line.type === "result");
  try {
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "opens", "is it green?"), ""]);
    await sender.receipt;
    await waitUntil(() => results().length > 0);
  } finally {
    sender.close();
    world.stdin.end();
    await world.running;
  }
  const prompts = world.agy.calls.filter((call) => call.method === "prompt");
  expect(prompts.map((call) => JSON.stringify(call.params.prompt))).toEqual([
    expect.stringContaining("is it green?"),
    expect.stringContaining("is it green?"),
  ]);
  expect(results().map((line) => line.is_error)).toEqual([false]);
});
