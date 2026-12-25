import { expect, test } from "bun:test";
import { isResult, scene } from "./_acp-mcp-app-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * What a page is given of the call that opened it, and what the conversation keeps of that call: the page gets the
 * server's answer whole, and the model's conversation only what `agy` gave the model.
 */

test("an app opened in a turn agy begins on its own gets its result", async () => {
  const world = await scene();
  try {
    await world.begin();
    await world.finish();
    await world.open("own");
    await world.call("own");
    world.close("own", "file:///agent-output");
    await waitUntil(() => world.emitted.some(isResult));
    expect(world.emitted.find(isResult)?.tool_use_result).toMatchObject({
      structuredContent: { value: "own" },
    });
  } finally {
    await world.end();
  }
});
