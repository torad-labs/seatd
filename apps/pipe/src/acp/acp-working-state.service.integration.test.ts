import { afterAll, expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { peerMessage, receivePeerReceipt, sendPeerLines } from "./_acp-peer-scene.ts";
import { startPeerSession, TURN_END } from "./_acp-peer-session-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";
import { isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The session record a peer and seatd's daemon read, with its real file and a real peer socket: a peer's message that
 * reaches a session while `agy` works on a turn of its own leaves the record busy until `agy` has answered it.
 */

const SETTLE_MS = 50;
const roots: string[] = [];
afterAll(async () => {
  endOwned();
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

async function statusIn(recordPath: string): Promise<string | undefined> {
  const record: unknown = await Bun.file(recordPath).json();
  if (!isJsonRecord(record)) {
    return undefined;
  }
  return stringField(record, "status");
}

test("a peer's message that arrives while agy works on its own leaves the record on disk busy while agy answers it", async () => {
  const answer = Promise.withResolvers<AgentAnswer>();
  const world = await startPeerSession(process.pid, {
    firstPrompt: answer.promise,
    trackRoot: (root: string): void => {
      roots.push(root);
    },
  });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(world.harness.emitted, "init-1") !== undefined);
    world.agy.emit(
      updateOf({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "The build finished; reading its output." },
      }),
    );
    await waitUntil(async () => (await statusIn(world.recordPath)) === "busy", "agy's own turn on record");

    await sendPeerLines(world.socketPath, [
      world.auth,
      peerMessage(world.root, "m1", "Are the tests green?"),
      "",
    ]);
    expect(await sender.receipt).toMatchObject(
      wireObject([
        ["status", "delivered"],
        ["orig_msg_id", "m1"],
      ]),
    );
    await waitUntil(() => world.agy.calls.some((call) => call.method === "prompt"));
    // Every record write the message's arrival asked for has landed.
    await Bun.sleep(SETTLE_MS);
    expect(await statusIn(world.recordPath)).toBe("busy");

    answer.resolve(TURN_END);
    await waitUntil(
      async () => (await statusIn(world.recordPath)) === "idle",
      "the answered message on record",
    );
  } finally {
    sender.close();
    answer.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
});
