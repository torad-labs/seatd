import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { openCodexWorld } from "./_codex-events-world.ts";

/*
 * A line Desktop sends that is not JSON never reaches Codex and never stops the lines after it, and it is not lost
 * without a word: seatd-pipe's log says a line was ignored, so a message that did not arrive can be told from one
 * Codex never saw.
 */

test("a line that is not JSON is logged as ignored, and the request after it is still answered", async () => {
  const world = await openCodexWorld([]);
  world.stdin.pushText("{this is not json");
  world.stdin.push(controlLine("usage-1", { subtype: "get_usage", skipBehaviors: true }));
  world.stdin.end();
  await world.running;

  expect(world.logs.filter((line) => line.includes("ignoring malformed input line"))).toHaveLength(1);
  expect(findControlReply(world.emitted, "usage-1")).toMatchObject({ type: "control_response" });
});
