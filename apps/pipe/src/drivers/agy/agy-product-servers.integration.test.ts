import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endOwned } from "../../acp/_acp-owned-processes.ts";
import {
  arrayField,
  parseJsonRecordLine,
  recordField,
  stringField,
  wireObject,
} from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { type Chat, desktopArgs, openChat } from "./_agy-stand-in-world.adapter.ts";

/*
 * The product check of what AGY can use and is told in a chat of Desktop's (`scripts/product-check-verdict.ts`): the servers Desktop gives the chat, and what
 * Desktop says of them and to its model. It goes through the `seatd-pipe` that ships, with
 * a stand-in for AGY on the terminal it holds.
 */

const LIMIT_MS = 60_000;
setDefaultTimeout(LIMIT_MS);
afterAll(endOwned);

/** How often a sentence is said, for a text far longer than AGY shows of a server by itself. */
const LONG = 400;

const tool = (name: string): JsonRecord => ({
  name,
  description: `Does ${name}.`,
  inputSchema: { type: "object" },
});

/** Plays Desktop for the servers it serves itself: each has its instructions and one tool. */
function serve(chat: Chat, served: Readonly<Record<string, { says: string; has: string }>>): void {
  chat.reading.observers.push((frame: JsonRecord): void => {
    const request = recordField(frame, "request");
    if (request?.subtype !== "mcp_message") {
      return;
    }
    const message = recordField(request, "message");
    const server = served[stringField(request, "server_name") ?? ""];
    const answer = wireObject([
      ["subtype", "error"],
      ["request_id", frame.request_id],
      ["error", "this server is not connected"],
    ]);
    if (server !== undefined) {
      let result: JsonRecord = { tools: [tool(server.has)] };
      if (message?.method === "initialize") {
        result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, instructions: server.says };
      }
      const rpc = { jsonrpc: "2.0", id: message?.id, result };
      Object.assign(answer, { subtype: "success", response: wireObject([["mcp_response", rpc]]) });
    }
    chat.send([
      ["type", "control_response"],
      ["response", answer],
    ]);
  });
}

/** What the stand-in has as it asks its model: the tools it listed, and what it was told just then. */
async function has(chat: Chat, message: string): Promise<{ tools: JsonRecord; told: string }> {
  const said = parseJsonRecordLine((await chat.reply(message)) ?? "");
  return { tools: recordField(said, "tools") ?? {}, told: arrayField(said, "told").join("\n") };
}

test("AGY has every server Desktop gives a chat, and what each is, before it answers", async () => {
  const chat = await openChat(desktopArgs);
  serve(chat, {
    "3f1c-parcels": { says: 'This connector is named "Parcels".', has: "find_parcel" },
    letters: { says: "Letters are read-only.", has: "read_letter" },
    wiki: { says: "The wiki is here now.", has: "read_page" },
  });
  const opened = await chat.open({
    sdkMcpServers: ["3f1c-parcels", "unreachable"],
    mcpServers: { wiki: { type: "stdio", command: "true" }, broken: { type: "http" } },
    appendSystemPrompt: "Always say please.",
  });
  expect(arrayField(opened, "seatd_unavailable")).toContain("mcpServers.broken");

  const first = await has(chat, "tools first");
  expect(first.tools).toMatchObject({ "3f1c-parcels": ["find_parcel"], wiki: [] });
  expect(first.told).toContain("Always say please.");
  expect(first.told).toContain('This connector is named "Parcels".');
  // The chat holds it from then on, so it is not told again.
  expect((await has(chat, "tools again")).told).toBe("");

  const servers = {
    "3f1c-parcels": { type: "sdk", name: "3f1c-parcels" },
    letters: { type: "sdk", name: "letters" },
    wiki: { type: "sdk", name: "wiki" },
  };
  expect(await chat.request({ subtype: "mcp_set_servers", servers })).toMatchObject({
    subtype: "success",
    response: { added: ["letters"], removed: ["unreachable"] },
  });
  const later = await has(chat, "tools later");
  expect(later.tools).toMatchObject({ letters: ["read_letter"], wiki: ["read_page"] });
  expect(later.told).toContain("Letters are read-only.");
  expect(later.told).toContain("The wiki is here now.");
  expect(later.told).not.toContain("Always say please.");
  await chat.close();
});

test("what Desktop says of its tools and its models reaches AGY whole, and by the names AGY calls them by", async () => {
  const ids = ["claude-fable-5-2", "claude-opus-5-5"];
  const chat = await openChat((root) => [
    ...desktopArgs(root),
    `--managed-settings=${JSON.stringify({ availableModels: ids })}`,
  ]);
  const long = "A session you start reports back with a note. ".repeat(LONG);
  const description = `Starts a session. ${"On initiation and context. ".repeat(LONG)}Pass a model as an id.`;
  const inputSchema = { properties: { title: { type: "string" } }, required: ["title"], type: "object" };
  const always = { name: "start", description, inputSchema, _meta: { "anthropic/alwaysLoad": true } };
  const manifest = {
    initializeResult: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, instructions: long },
    toolsListResult: { tools: [always, tool("list")] },
  };
  await chat.open({
    systemPrompt: [
      "x-anthropic-billing-header: cc_version=2.1.284.abc; cc_entrypoint=sdk-cli;",
      "Keep this.",
    ],
    sdkMcpServers: ["Desk tools"],
    sdkMcpServerManifests: Object.fromEntries([["Desk tools", manifest]]),
  });
  const { tools, told } = await has(chat, "tools first");
  expect(Object.keys(tools)).toEqual(["Desk_tools"]);
  for (const part of [
    "Keep this.",
    long.trimEnd(),
    description,
    JSON.stringify(inputSchema),
    "`Desk_tools` tool `start` (Claude Desktop's `mcp__Desk_tools__start`)",
    "Tools of `Desk_tools` to read before the first call: `list`.",
    "`claude-fable-5-2`, `claude-opus-5-5`",
  ]) {
    expect(told).toContain(part);
  }
  // Neither is for AGY: whom Claude Code bills, and what a tool does that AGY reads up on first.
  expect(told).not.toContain("x-anthropic-billing-header");
  expect(told).not.toContain("Does list.");
  await chat.close();
});

test("a server Desktop turns off or connects again is so for AGY, and AGY is told", async () => {
  const chat = await openChat(desktopArgs);
  serve(chat, { letters: { says: "Letters are read-only.", has: "read_letter" } });
  await chat.open({ sdkMcpServers: ["letters"] });
  await has(chat, "tools first");
  const turn = (isOn: boolean): Promise<JsonRecord> =>
    chat.request({ subtype: "mcp_toggle", serverName: "letters", enabled: isOn });
  const status = async (): Promise<unknown> =>
    recordField(await chat.request({ subtype: "mcp_status" }), "response")?.mcpServers;

  expect(await turn(false)).toMatchObject({ subtype: "success" });
  expect(await status()).toMatchObject([{ name: "letters", status: "disabled" }]);
  expect((await has(chat, "tools off")).told).toContain("cannot be called: `letters`");
  expect(await turn(true)).toMatchObject({ subtype: "success" });
  expect((await has(chat, "tools on")).told).toContain("Letters are read-only.");
  expect(await chat.request({ subtype: "mcp_reconnect", serverName: "letters" })).toMatchObject({
    subtype: "success",
  });
  expect(await chat.request({ subtype: "mcp_reconnect", serverName: "nobody" })).toMatchObject({
    subtype: "error",
  });
  expect((await has(chat, "tools still")).tools).toMatchObject({ letters: ["read_letter"] });
  await chat.close();
});
