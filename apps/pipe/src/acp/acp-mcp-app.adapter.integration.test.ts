import { expect, test } from "bun:test";
import { parsedRecord } from "./_acp-fake.ts";
import {
  blockOf,
  FIRST_OF_TWO,
  isResult,
  LATE_URI,
  LINK,
  pageAt,
  READ,
  scene,
  URI,
} from "./_acp-mcp-app-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

test("Desktop discovers only UI metadata, reads the declared view, and receives the original result live and on replay", async () => {
  const world = await scene();
  try {
    expect(world.emitted.find((frame) => frame.subtype === "init")?.capabilities).toEqual(
      expect.arrayContaining(["mcp_read_resource_v1", "mcp_tool_ui_meta_v1"]),
    );
    await world.begin();
    const status = await world.ask("status", { subtype: "mcp_status" });
    expect(status?.response).toMatchObject({
      mcpServers: [
        {
          name: "editor",
          status: "connected",
          tools: [{ name: "show", ...wireObject([["_meta", { ui: { resourceUri: URI } }]]) }],
        },
      ],
    });
    expect(JSON.stringify(status)).not.toContain("not for status");
    expect((await world.ask("page", READ))?.response).toEqual(pageAt(URI));
    await world.open("one");
    await world.call("first");
    world.close("one", "file:///agent-output");
    await waitUntil(() => world.emitted.some(isResult));
  } finally {
    await world.end();
  }
  const meta = { structuredContent: { value: "first" }, resourceLinks: [LINK] };
  const content = [
    { type: "resource_link", ...LINK },
    { type: "text", text: "first" },
  ];
  const live = world.emitted.find(isResult);
  expect(live?.tool_use_result).toEqual({ content, ...meta });
  expect(blockOf(live)).toMatchObject(
    wireObject([
      ["tool_use_id", "one"],
      ["content", "file:///agent-output"],
    ]),
  );
  const kept = world.lines.map(parsedRecord).find((line) => line?.mcpMeta);
  expect(kept?.mcpMeta).toEqual(meta);
  expect(kept?.toolUseResult).toEqual(content);
});

test.each([
  ["ahead of the first page", { toolsListResult: FIRST_OF_TWO }],
  ["nothing ahead", null],
])("an app on a later page of the server's tools is offered: Desktop says %s", async (_said, manifest) => {
  const world = await scene({ manifest });
  try {
    await world.begin();
    const status = await world.ask("status", { subtype: "mcp_status" });
    expect(status?.response).toMatchObject({
      mcpServers: [
        {
          tools: [
            { name: "show", ...wireObject([["_meta", { ui: { resourceUri: URI } }]]) },
            { name: "late", ...wireObject([["_meta", { ui: { resourceUri: LATE_URI } }]]) },
          ],
        },
      ],
    });
    for (const uri of [URI, LATE_URI]) {
      expect((await world.ask(uri, { ...READ, uri }))?.response).toEqual(pageAt(uri));
    }
    await world.open("one", "late");
    await world.call("one", "late");
    world.close("one", "file:///agent-output");
    await waitUntil(() => world.emitted.some(isResult));
    expect(world.emitted.find(isResult)?.tool_use_result).toMatchObject({
      structuredContent: { value: "one" },
    });
  } finally {
    await world.end();
  }
});

test("identical overlapping calls follow the matching result, not the order of arrival", async () => {
  const world = await scene();
  try {
    await world.begin();
    await world.open("one");
    await world.open("two");
    await world.call("first");
    await world.call("second");
    world.close("two", "second");
    world.close("one", "first");
    await waitUntil(() => world.emitted.filter(isResult).length === 2);
    expect(world.emitted.filter(isResult).map((frame) => frame.tool_use_result)).toMatchObject([
      { structuredContent: { value: "second" } },
      { structuredContent: { value: "first" } },
    ]);
  } finally {
    await world.end();
  }
});

test("an ambiguous app pair stays text-only and cannot supply the next invocation", async () => {
  const world = await scene();
  try {
    await world.begin();
    await world.open("one");
    await world.open("two");
    await world.call("first");
    await world.call("second");
    world.close("two", "file:///unknown");
    world.close("one", "file:///unknown");
    await waitUntil(() => world.emitted.filter(isResult).length === 2);
    expect(world.emitted.filter(isResult).map((frame) => frame.tool_use_result)).toEqual([
      undefined,
      undefined,
    ]);
    await world.open("three");
    await world.call("next");
    world.close("three", "file:///next");
    await waitUntil(() => world.emitted.some((frame) => frame.tool_use_result !== undefined));
    expect(world.emitted.findLast(isResult)?.tool_use_result).toMatchObject({
      structuredContent: { value: "next" },
    });
  } finally {
    await world.end();
  }
});

test("a server turned off and on again keeps its apps, and a call from before cannot supply one", async () => {
  const world = await scene();
  try {
    await world.begin();
    await world.open("old");
    await world.call("old");
    await world.ask("remove", { subtype: "mcp_set_servers", servers: {} });
    // As Desktop adds a server back: by name, saying nothing ahead of its tools.
    await world.ask("add", {
      subtype: "mcp_set_servers",
      servers: { editor: { type: "sdk", name: "editor" } },
    });
    world.close("old", "ordinary");
    await waitUntil(() => world.emitted.some(isResult));
    const old = world.emitted.find(isResult);
    expect(old?.tool_use_result).toBeUndefined();
    expect(blockOf(old)?.content).toBe("ordinary");

    const status = await world.ask("status", { subtype: "mcp_status" });
    expect(status?.response).toMatchObject({
      mcpServers: [{ tools: [wireObject([["_meta", { ui: { resourceUri: URI } }]])] }],
    });
    expect((await world.ask("page", READ))?.response).toEqual(pageAt(URI));
    await world.open("new");
    await world.call("new");
    world.close("new", "file:///agent-output");
    await waitUntil(() => world.emitted.filter(isResult).length === 2);
    expect(world.emitted.findLast(isResult)?.tool_use_result).toMatchObject({
      structuredContent: { value: "new" },
    });
  } finally {
    await world.end();
  }
});

test.each([true, false])("an unavailable page is not forwarded (disabled: %s)", async (isOff) => {
  const world = await scene({ isOff });
  try {
    await world.begin();
    expect((await world.ask("other", { ...READ, uri: "file:///private" }))?.subtype).toBe("error");
    expect((await world.ask("unknown", { ...READ, serverName: "unknown" }))?.subtype).toBe("error");
    if (!isOff) {
      await world.ask("remove", { subtype: "mcp_set_servers", servers: {} });
    }
    expect((await world.ask("removed", READ))?.subtype).toBe("error");
    expect(world.emitted.some((frame) => recordField(frame, "request")?.subtype === "mcp_message")).toBe(
      false,
    );
  } finally {
    await world.end();
  }
});
