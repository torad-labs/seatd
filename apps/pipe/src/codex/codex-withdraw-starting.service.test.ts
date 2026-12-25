import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, wireObject } from "../acp/acp-json.policy.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { holdOf } from "./_codex-send-now-phases.ts";
import {
  DEFAULT_EDGES,
  endTurn,
  firstMessageRunning,
  gate,
  initialized,
  openWorld,
  resultsOf,
  turnInputs,
  userLine,
  type World,
} from "./_codex-send-now-world.ts";

/*
 * Withdrawing the message Codex is being started for: Codex has not had it, so it is taken back as one still waiting
 * is, and nothing more is done or said of it, however the start turns out.
 */

async function withdrawn(world: World, uuid: string, requestId: string): Promise<JsonRecord | undefined> {
  const request = wireObject([
    ["subtype", "cancel_async_message"],
    ["message_uuid", uuid],
  ]);
  world.stdin.push(controlLine(requestId, request));
  await waitUntil(() => findControlReply(world.emitted, requestId) !== undefined, `${requestId} answered`);
  return recordField(recordField(findControlReply(world.emitted, requestId), "response"), "response");
}

test("a message withdrawn while Codex starts for it is never given, and the next one is", async () => {
  const hold = holdOf("codex-starting");
  const world = openWorld(hold.edges);
  await hold.reach(world);
  world.stdin.push(userLine("u-2"));
  expect(await withdrawn(world, "u-1", "withdraw-1")).toEqual(
    wireObject([
      ["cancelled", true],
      ["message_uuid", "u-1"],
    ]),
  );
  // Asked again, there is no such message; and a Stop finds nothing running.
  expect(await withdrawn(world, "u-1", "withdraw-2")).toEqual({ cancelled: false });
  world.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
  await waitUntil(() => findControlReply(world.emitted, "stop-1") !== undefined, "Stop answered");
  expect(resultsOf(world)).toEqual([]);

  hold.release(world);
  await waitUntil(() => world.given.length > 0, "Codex given a message");
  endTurn(world, "turn-1");
  await waitUntil(() => resultsOf(world).length === 1, "u-2 answered");
  world.stdin.end();
  await world.running;
  expect(world.given).toEqual(["u-2"]);
  expect(JSON.stringify(turnInputs(world))).not.toContain("u-1");
  expect(resultsOf(world).map((frame) => frame.stop_reason)).toEqual(["end_turn"]);
  expect(world.emitted.some((frame) => frame.type === "user" && frame.uuid === "u-1")).toBe(false);
});

test("a Codex that cannot start says nothing of the message withdrawn meanwhile", async () => {
  const start = gate();
  const world = openWorld({
    ...DEFAULT_EDGES,
    startCodex: async (call: number, _codex: FakeRpc): Promise<undefined> => {
      if (call > 1) {
        await start.wait();
      }
    },
  });
  await initialized(world);
  world.stdin.push(userLine("u-1"));
  await waitUntil(start.isReached, "Codex being started");
  expect(await withdrawn(world, "u-1", "withdraw-1")).toMatchObject({ cancelled: true });
  start.open();
  world.stdin.end();
  await world.running;
  expect(resultsOf(world)).toEqual([]);
});

test("a message Codex already has is not withdrawn", async () => {
  const world = openWorld(DEFAULT_EDGES);
  await firstMessageRunning(world);
  expect(await withdrawn(world, "u-1", "withdraw-1")).toEqual({ cancelled: false });
  endTurn(world, "turn-1");
  await waitUntil(() => resultsOf(world).length === 1, "u-1 answered");
  world.stdin.end();
  await world.running;
});
