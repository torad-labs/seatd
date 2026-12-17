import { afterAll, expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { peerMessage, receivePeerReceipt, sendPeerLines } from "./_acp-peer-scene.ts";
import { startPeerSession, TURN_END } from "./_acp-peer-session-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Stop for a message `agy` has not been given (#119) while a peer's message waits ahead of it, on a session whose `agy`
 * takes messages into a running turn: the person's message is not taken into the peer's turn once that turn begins,
 * and is answered as stopped after it, never given to `agy`.
 */

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

/** The receipt a peer's sender gets once its message was delivered. */
function deliveredReceiptOf(id: string): JsonRecord {
  return wireObject([
    ["status", "delivered"],
    ["orig_msg_id", id],
  ]);
}

test("a message a Stop reached while a peer's message waited is not steered into the peer's turn, and is stopped", async () => {
  const peerTurn = Promise.withResolvers<AcpAnswer>();
  const busy = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const world = await startPeerSession(process.pid, {
    canSteer: true,
    firstPrompt: peerTurn.promise,
    beforeBusyWrite: async (): Promise<void> => {
      busy.resolve();
      await written.promise;
    },
    trackRoot: (root: string): void => {
      roots.push(root);
    },
  });
  const sender = await receivePeerReceipt(world.root);
  const prompts = (): readonly string[] =>
    world.agy.calls
      .filter((call) => call.method === "session/prompt")
      .map((call) => JSON.stringify(call.params.prompt));
  const resultOf = (uuid: string): string | undefined =>
    world.harness.emitted
      .filter((line) => line.type === "result" && stringField(line, "user_message_uuid") === uuid)
      .map((line) => `${String(line.is_error)} ${stringField(line, "stop_reason") ?? ""}`)
      .join(", ") || undefined;
  try {
    await sendPeerLines(world.socketPath, [
      world.auth,
      peerMessage(world.root, "p-1", "the peer's task"),
      "",
    ]);
    await busy.promise;
    world.stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "my own task" } });
    world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
    await waitUntil(
      () => findControlReply(world.harness.emitted, "stop-1") !== undefined,
      "the Stop answered",
    );
    written.resolve();
    await waitUntil(() => prompts().length > 0, "the peer's message given to agy");
    peerTurn.resolve(TURN_END);
    await waitUntil(
      () => resultOf("u-1") !== undefined || prompts().length > 1,
      "the stopped message's result, or the message given to agy",
    );
    expect(prompts()).toEqual([expect.stringContaining("the peer's task")]);
    expect(resultOf("u-1")).toBe("false cancelled");
    // The Stop left the peer's message to run, and its sender is told it was delivered.
    expect(await sender.receipt).toMatchObject(deliveredReceiptOf("p-1"));
  } finally {
    sender.close();
    written.resolve();
    peerTurn.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
});
