import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";
import {
  DEFAULT_EDGES,
  endTurn,
  firstMessageRunning,
  openWorld,
  resultsOf,
  userLine,
} from "./_codex-send-now-world.ts";

/*
 * What Desktop is told of a message it sent to `seatd-pipe --codex`, as Claude Code tells it with `command_lifecycle`:
 * `queued` as soon as the message is taken in, even while another turn runs, and `started` when its own turn begins,
 * under the uuid Desktop sent.
 */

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
