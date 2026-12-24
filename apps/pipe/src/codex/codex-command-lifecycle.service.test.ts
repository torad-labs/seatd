import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import {
  DEFAULT_EDGES,
  endTurn,
  firstMessageRunning,
  gate,
  initialized,
  openWorld,
  resultsOf,
  userLine,
} from "./_codex-send-now-world.ts";

/*
 * What Desktop is told of a message it sent to `seatd-pipe --codex`, as Claude Code tells it with `command_lifecycle`:
 * `queued` as soon as the message is taken in, even while another turn runs, and `started` when its own turn begins,
 * under the uuid Desktop sent.
 */

/** Long enough for the session to read a line pushed to its stdin; Codex's start is held, so nothing races it. */
const READ_SETTLE_MS = 20;

function lifecycleOf(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted
    .filter((frame) => stringField(frame, "type") === "command_lifecycle")
    .map((frame) => `${stringField(frame, "state")}:${stringField(frame, "command_uuid")}`);
}

test("a message sent while a Codex turn runs is told queued at once, and started only when its own turn begins", async () => {
  const world = openWorld(DEFAULT_EDGES);
  await firstMessageRunning(world);
  world.stdin.push(userLine("u-2"));
  await waitUntil(() => lifecycleOf(world.emitted).includes("queued:u-2"), "u-2 told queued");
  expect(lifecycleOf(world.emitted)).toEqual(["queued:u-1", "started:u-1", "queued:u-2"]);

  endTurn(world, "turn-1");
  await waitUntil(() => world.given.includes("u-2"), "u-2's turn given to Codex");
  endTurn(world, "turn-2");
  await waitUntil(() => resultsOf(world).length === 2, "both messages answered");
  world.stdin.end();
  await world.running;

  expect(lifecycleOf(world.emitted)).toEqual(["queued:u-1", "started:u-1", "queued:u-2", "started:u-2"]);
  const firstResult = world.emitted.findIndex((frame) => stringField(frame, "type") === "result");
  const started = world.emitted.findIndex(
    (frame) =>
      stringField(frame, "type") === "command_lifecycle" &&
      stringField(frame, "state") === "started" &&
      stringField(frame, "command_uuid") === "u-2",
  );
  expect(started).toBeGreaterThan(firstResult);
  const told = world.emitted.find((frame) => stringField(frame, "type") === "command_lifecycle");
  expect(told).toEqual(
    wireObject([
      ["type", "command_lifecycle"],
      ["command_uuid", "u-1"],
      ["state", "queued"],
      ["session_id", "desktop-send-now"],
    ]),
  );
});

test("launched with --continue, a message is told queued only once system/init has named the session's id", async () => {
  const start = gate();
  const world = openWorld({
    ...DEFAULT_EDGES,
    // No --session-id and no --resume: the session's id is Codex's thread, known once Codex opens.
    argv: ["--model=claude-oai--6.2-sol", "--continue"],
    startCodex: async (_call: number, codex: FakeRpc): Promise<FakeRpc> => {
      await start.wait();
      return codex;
    },
  });
  world.stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(start.isReached, "Codex being started");
  world.stdin.push(userLine("u-1"));
  // The line is read in the next ticks; Codex stays held at its start meanwhile, so no id is known when it is.
  await Bun.sleep(READ_SETTLE_MS);
  // Taken in while no id is known: nothing is said of it yet.
  expect(lifecycleOf(world.emitted)).toEqual([]);

  start.open();
  await waitUntil(() => world.given.includes("u-1"), "u-1's turn given to Codex");
  endTurn(world, "turn-1");
  await waitUntil(() => resultsOf(world).length === 1, "u-1 answered");
  world.stdin.end();
  await world.running;

  expect(lifecycleOf(world.emitted)).toEqual(["queued:u-1", "started:u-1"]);
  const init = world.emitted.findIndex((frame) => stringField(frame, "subtype") === "init");
  const firstTold = world.emitted.findIndex((frame) => stringField(frame, "type") === "command_lifecycle");
  expect(init).toBeGreaterThanOrEqual(0);
  expect(firstTold).toBeGreaterThan(init);
  const named = stringField(world.emitted[init], "session_id");
  expect(named).toBe("thread-1");
  const told = world.emitted.filter((frame) => stringField(frame, "type") === "command_lifecycle");
  expect(told.map((frame) => stringField(frame, "session_id"))).toEqual([named, named]);
});

test("launched with --continue, a message withdrawn while Codex starts is never told queued, the one being given is", async () => {
  const start = gate();
  const world = openWorld({
    ...DEFAULT_EDGES,
    argv: ["--model=claude-oai--6.2-sol", "--continue"],
    // Codex cannot start for initialize, so it is started again, and held, for the first message.
    startCodex: async (call: number, codex: FakeRpc): Promise<FakeRpc | undefined> => {
      if (call === 1) {
        return undefined;
      }
      await start.wait();
      return codex;
    },
  });
  await initialized(world);
  world.stdin.push(userLine("u-1"));
  await waitUntil(start.isReached, "Codex being started for u-1");
  world.stdin.push(userLine("u-2"));
  world.stdin.push(
    controlLine(
      "withdraw-1",
      wireObject([
        ["subtype", "cancel_async_message"],
        ["message_uuid", "u-2"],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(world.emitted, "withdraw-1") !== undefined, "u-2 withdrawn");
  expect(findControlReply(world.emitted, "withdraw-1")?.response).toMatchObject({
    response: { cancelled: true },
  });
  // Both were taken in while no id was known: nothing is said of either yet.
  expect(lifecycleOf(world.emitted)).toEqual([]);

  start.open();
  await waitUntil(() => world.given.includes("u-1"), "u-1's turn given to Codex");
  endTurn(world, "turn-1");
  await waitUntil(() => resultsOf(world).length === 1, "u-1 answered");
  world.stdin.end();
  await world.running;

  // u-1, still being given to Codex when it opened, is told; u-2, withdrawn before, never is.
  expect(lifecycleOf(world.emitted)).toEqual(["queued:u-1", "started:u-1"]);
  expect(world.given).not.toContain("u-2");
});
