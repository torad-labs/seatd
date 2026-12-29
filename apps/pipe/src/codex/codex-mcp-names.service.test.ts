import { expect, test } from "bun:test";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, wireObject } from "../acp/acp-json.policy.ts";
import { notice, THREAD_ID } from "./_codex-restart-fake.ts";
import {
  ask,
  beginTurn,
  closeWorld,
  connectors,
  EXTERNAL,
  endTurn,
  lastCodex,
  lastStarted,
  openRestartWorld,
} from "./_codex-restart-world.ts";

/*
 * MCP servers whose names Codex cannot take (codex-cli 0.170.0 refuses a space, and splits a name at its dots): Codex
 * is given each under a name of its own, and Desktop is told of it by the name Desktop gave.
 */

const CALL = { type: "mcpToolCall", id: "call-1", server: "a_b_2", tool: "open", arguments: {} };

test("a server is given to Codex under a name it takes, and read back under Desktop's", async () => {
  const world = await openRestartWorld();
  await ask(world, {
    subtype: "mcp_set_servers",
    servers: wireObject([
      ["a.b", EXTERNAL],
      ["a_b", EXTERNAL],
      ["Claude Browser", { type: "sdk" }],
    ]),
  });
  await beginTurn(world, "Open the page");
  const codex = lastCodex(world);
  expect(lastStarted(world).servers).toEqual(["a_b_2", "a_b", "Claude_Browser"]);
  expect(await connectors(world)).toEqual({
    "a.b": "connected",
    ...wireObject([["a_b", "connected"]]),
    "Claude Browser": "connected",
  });

  codex.emit(notice("item/started", { threadId: THREAD_ID, item: { ...CALL, status: "inProgress" } }));
  codex.emit(notice("item/completed", { threadId: THREAD_ID, item: { ...CALL, status: "completed" } }));
  await waitUntil(() => JSON.stringify(world.emitted).includes("mcp__a_b__open"), "the call drawn");
  expect(JSON.stringify(world.emitted)).not.toContain("a_b_2");

  codex.emit({
    ...notice("mcpServer/elicitation/request", {
      threadId: THREAD_ID,
      serverName: "Claude_Browser",
      message: "Which page?",
      mode: "form",
      requestedSchema: { type: "object", properties: {} },
    }),
    id: "question-1",
  });
  const question = (): JsonRecord | undefined =>
    world.emitted
      .map((line) => recordField(line, "request"))
      .find((request) => request?.subtype === "elicitation");
  await waitUntil(() => question() !== undefined, "the question asked");
  expect(question()?.mcp_server_name).toBe("Claude Browser");

  await ask(world, { subtype: "mcp_read_resource", serverName: "Claude Browser", uri: "ui://page" });
  expect(codex.calls.find(({ method }) => method === "mcpServer/resource/read")?.params.server).toBe(
    "Claude_Browser",
  );
  await endTurn(world);
  await closeWorld(world);
});
