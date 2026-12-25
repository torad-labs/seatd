import { expect, test } from "bun:test";
import { parsedRecord } from "./_acp-fake.ts";
import { blockOf, isResult, scene } from "./_acp-mcp-app-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * What a page is given of the call that opened it, and what the conversation keeps of that call: the page gets the
 * server's answer whole, and the model's conversation only what `agy` gave the model.
 */

/** What `agy` says a call gave the model. */
const TOLD = "Two files: THE REPORT BODY";

/** The first call's result as Desktop was shown it and as the transcript keeps it, when the server answers `called`. */
async function shownFor(
  called: JsonRecord,
): Promise<{ readonly live: JsonRecord | undefined; readonly kept: JsonRecord | undefined }> {
  const world = await scene({ called });
  try {
    await world.begin();
    await world.open("one");
    await world.call("one");
    world.close("one", TOLD);
    await waitUntil(() => world.emitted.some(isResult));
  } finally {
    await world.end();
  }
  const kept = world.lines.map(parsedRecord).find((line) => blockOf(line)?.type === "tool_result");
  return { live: world.emitted.find(isResult), kept };
}

test("a page gets every part the server answered, and the conversation keeps the text agy gave the model", async () => {
  const content = [
    { type: "text", text: "Two files:" },
    {
      type: "resource",
      resource: { uri: "file:///report", mimeType: "text/plain", text: "THE REPORT BODY" },
    },
    { type: "resource_link", uri: "https://example.test/report", name: "Report" },
    { type: "image", data: "aGk=", mimeType: "image/png" },
  ];
  const structuredContent = { files: 2 };
  const { live, kept } = await shownFor({ content, structuredContent });
  expect(blockOf(live)?.content).toBe(TOLD);
  expect(blockOf(kept)?.content).toBe(TOLD);
  expect(live?.tool_use_result).toEqual({ content, structuredContent });
  expect(kept).toMatchObject({ toolUseResult: content, mcpMeta: { structuredContent } });
});

test("a page gets the server's own data, without the orders meant for Claude Code", async () => {
  const content = [{ type: "text", text: "Two files:" }];
  const rows = wireObject([["_meta", { rows: [1, 2] }]]);
  const both = await shownFor({
    content,
    ...wireObject([["_meta", { rows: [1, 2], "claude/endTurn": true }]]),
  });
  expect(both.live?.tool_use_result).toEqual({ content, ...rows });
  expect(both.kept?.mcpMeta).toEqual(rows);
  const order = await shownFor({ content, ...wireObject([["_meta", { "claude/endTurn": true }]]) });
  expect(order.live?.tool_use_result).toEqual({ content });
  expect(order.kept?.mcpMeta).toBeUndefined();
});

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
