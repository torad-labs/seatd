import { afterAll, expect, test } from "bun:test";
import { openOwnedConnection } from "./_acp-owned-connection.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { drawerScene, endOverAcp, endsOf, listed, nameOverAcp, spawn } from "./_acp-subagent-drawer-scene.ts";
import type { AcpConnection } from "./acp.types.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";

/*
 * A stop made of a subagent whose `agy` has stopped reading. The child is a real process that never reads its
 * stdin, and the test fills that pipe through the real channel, so the cancel written after it is never taken: the
 * write `notifyFlushed` waits on does not finish. The stop is answered all the same, within its one deadline, and
 * not as a stop that took effect: the row stays, and ends only when ACP says so. What Desktop is told of it, through
 * the session, is in `acp-session-stop-subagent-stalled.service.test.ts`.
 */

afterAll(endOwned);

const CALL = "sub-1";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";
/** More than a pipe holds on either host, written in pieces as large as a pipe. */
const PIECE_BYTES = 65_536;
const PIECE = "x".repeat(PIECE_BYTES);
const PIECES = 64;
/** Long enough for a write the pipe had room for to have finished. */
const WRITE_SETTLE_MS = 300;
/** The stop's whole deadline, and what an answer within it is held to on a busy host. */
const DEADLINE_MS = 400;
const ANSWER_BOUND_MS = 4000;

/** A real child of the channel that never reads what it is written. */
function unreadingAgy(): AcpConnection {
  const { connection } = openOwnedConnection(parseClaudeArgs([]), {
    bridge: parseAcpBridgeConfig(["--acp-bin=/bin/sh", "--acp-arg=-c", "--acp-arg=exec sleep 120"]),
    cwd: "/tmp",
    env: Object.fromEntries([["PATH", Bun.env.PATH ?? "/usr/bin:/bin"]]),
  });
  if (connection === undefined) {
    throw new Error("the child could not be started");
  }
  return connection;
}

/** Whether `written` is still not finished once a write the pipe had room for would be. */
async function isStalled(written: Promise<boolean> | undefined): Promise<boolean> {
  const finished = Promise.resolve(written).then((): boolean => false);
  return await Promise.race([finished, Bun.sleep(WRITE_SETTLE_MS).then((): boolean => true)]);
}

test("a subagent stop whose cancel agy never reads, its pipe full, is answered within the deadline and not as a success", async () => {
  const agy = unreadingAgy();
  try {
    for (let piece = 0; piece < PIECES; piece += 1) {
      agy.notify("session/update", { fill: PIECE });
    }
    // The pipe is full and the child is not reading: a write through the channel does not finish.
    expect(await isStalled(agy.notifyFlushed?.("session/update", {}))).toBe(true);

    const scene = drawerScene();
    const row = spawn(scene, CALL);
    nameOverAcp(scene, { callId: CALL, conversationId: CONVERSATION });
    const startedAt = Date.now();
    const made = await scene.drawer.cancelSubagent(CALL, {
      send: () => agy.notifyFlushed?.("session/cancel", { sessionId: CONVERSATION }),
      withinMs: DEADLINE_MS,
    });
    expect(Date.now() - startedAt).toBeLessThan(ANSWER_BOUND_MS);
    // Not `stopped`, the one outcome Desktop is answered success for (`acp-session-stop.policy.ts`).
    expect(made.outcome).toBe("undelivered");
    // Nothing was told of the row: it runs, as far as anything shows, and is still listed.
    expect(endsOf(scene, CALL)).toEqual([]);
    expect(listed(scene)).toEqual([row]);

    // Its one end is what ACP confirms later, and the stop that was answered stays as answered.
    endOverAcp(scene, CALL, "cancelled");
    expect(await made.lateEnd).toBe(true);
    expect(endsOf(scene, CALL)).toEqual(["stopped"]);
  } finally {
    agy.close();
  }
});
