import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField } from "../acp/acp-json.policy.ts";
import { openCodexWorld } from "./_codex-events-world.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";

/* A connector's page, asked for in a session that was switched to Codex after the page was drawn. */

const PAGE = { uri: "ui://docs/page", mimeType: "text/html", text: "<p>Docs</p>" };

test("a connector's page is read through Codex, and what Codex cannot read says why", async () => {
  const codex = createFakeCodex((method, params): CodexAnswer => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "mcpServer/resource/read" && params.uri !== PAGE.uri) {
      return { kind: "refused", code: -32_602, message: "no such page" };
    }
    return { kind: "result", result: { contents: [PAGE] } };
  });
  const world = await openCodexWorld([codex], ["Claude Browser"]);
  const read = async (uri: string): Promise<JsonRecord | undefined> => {
    world.stdin.push(controlLine(uri, { subtype: "mcp_read_resource", serverName: "Claude Browser", uri }));
    await waitUntil(() => findControlReply(world.emitted, uri) !== undefined, `the answer for ${uri}`);
    return recordField(findControlReply(world.emitted, uri), "response");
  };
  const page = await read(PAGE.uri);
  const gone = await read("ui://docs/gone");
  const file = await read("file:///etc/passwd");
  world.stdin.end();
  await world.running;

  expect(page).toMatchObject({ subtype: "success", response: { contents: [PAGE] } });
  expect(gone).toMatchObject({ subtype: "error", error: expect.stringContaining("no such page") });
  expect(file).toMatchObject({ subtype: "error" });
  expect(codex.calls.filter(({ method }) => method === "mcpServer/resource/read")).toEqual([
    {
      method: "mcpServer/resource/read",
      params: { threadId: "thread-1", server: "Claude_Browser", uri: PAGE.uri },
    },
    expect.objectContaining({
      params: { threadId: "thread-1", server: "Claude_Browser", uri: "ui://docs/gone" },
    }),
  ]);
});
