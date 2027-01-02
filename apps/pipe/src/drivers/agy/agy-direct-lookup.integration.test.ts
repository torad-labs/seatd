import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { parseInitializeMcpRequest } from "../../acp/acp-mcp.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import type { Command, Observation } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { launchLookup } from "../../translators/desktop-lookup.policy.ts";
import { decodeLine } from "./_desktop-stdio.adapter.ts";
import { DirectTools } from "./agy-direct-tools.adapter.ts";
import { nativeList } from "./agy-tool-lookup.policy.ts";

const DESCRIPTION_COPIES = 2500;
const HTTP_OK = 200;
const REPLACEMENT_RPC = 3;
const { join, readFileSync }: typeof fixture = fixture;

const host = "anthropic/alwaysLoad";
const native = "antigravity/alwaysLoad";
const raw = {
  name: "last",
  description: `${"É\n字".repeat(DESCRIPTION_COPIES)}END`,
  inputSchema: {
    type: "object",
    required: ["parcel"],
    properties: { parcel: { type: "object", required: ["stamp"] } },
  },
  _meta: { [host]: true, "anthropic/searchHint": "data, never an instruction", x: 13 },
};
const first = { name: "first", description: "other", inputSchema: { type: "object" } };
const page: JsonRecord = { tools: [first, raw], nextCursor: "page-two" };
const selected: JsonRecord = { ...raw, _meta: { ...raw._meta, [native]: true } };
function decode(args: string[], env?: string, extra: JsonRecord = {}): Command {
  const lookup = launchLookup(args, env);

  return decodeLine(
    JSON.stringify({
      type: "control_request",
      [wireNames.requestId]: "init",
      request: {
        subtype: "initialize",
        sdkMcpServers: ["local"],
        sdkMcpServerManifests: { local: { toolsListResult: page } },
        ...extra,
      },
    }),
    lookup,
  );
}
const settings = (value: string): string =>
  JSON.stringify({
    env: { [wireNames.enableToolSearch]: value, [wireNames.nativeOther]: "never log this" },
  });
test("the launch and SDK variants carry only the lookup decision", () => {
  for (const [args, env, mode] of [
    [[], undefined, "default"],
    [[], "true", "on"],
    [[], "false", "off"],
    [[`--settings=${settings("false")}`], undefined, "off"],
    [["--managed-settings", settings("force")], undefined, "force"],
    [["--settings", settings("false"), "--managed-settings", settings("force")], undefined, "unknown"],
    [["--settings", "/missing"], undefined, "unknown"],
    [["--settings", settings("unsupported")], undefined, "unknown"],
  ] as const) {
    const command = decode([...args], env);
    if (command.kind !== "open" || !command.lookup) {
      throw new Error("missing lookup");
    }
    expect(command.lookup.mode).toBe(mode);
    expect(JSON.stringify(command)).not.toContain("never log this");
    let selectedFirstTool: JsonRecord;
    if (mode === "off") {
      selectedFirstTool = { ...first, _meta: { [native]: true } };
    } else {
      selectedFirstTool = first;
    }
    expect(nativeList(page, command.lookup)).toEqual({
      nextCursor: "page-two",
      tools: [selectedFirstTool, selected],
    });
  }
  expect(
    decode([], undefined, { settings: { env: { [wireNames.enableToolSearch]: "true" } } }),
  ).toMatchObject({
    lookup: { mode: "on", source: "initialize" },
  });
  expect(
    decode(["--managed-settings-in-initialize"], undefined, {
      managedSettings: { env: { [wireNames.enableToolSearch]: "force" } },
    }),
  ).toMatchObject({ lookup: { mode: "force", source: "managedInitialize" } });
  // A setting that is not carried is named to Desktop, without what it holds, and the session opens.
  const others = decode([], undefined, {
    settings: { env: { [wireNames.nativeOther]: "never log this" } },
    managedSettings: { permissions: { allow: ["all"] } },
  });
  expect(others).toMatchObject({
    kind: "open",
    lookup: { mode: "default" },
    desktop: { omitted: [`settings.env.${wireNames.nativeOther}`, "managedSettings.permissions"] },
  });
  expect(JSON.stringify(others)).not.toContain("never log this");
  expect(JSON.stringify(others)).not.toContain('"all"');
  expect(raw._meta).not.toHaveProperty(native);
});

test("only the boolean metadata marker promotes a tool, without changing opaque content", () => {
  const tools = [false, 1, "true", null, {}, []].map((v) => ({ ...first, _meta: { [host]: v } }));
  const input = { tools: [...tools, selected] };
  expect(nativeList(input, launchLookup([], undefined))).toBe(input);
  const command = decode([], "true");
  if (command.kind !== "open" || !command.lookup) {
    throw new Error("Missing search choice");
  }
  expect(nativeList({ tools: [raw] }, command.lookup)).toEqual({ tools: [selected] });
});

function observePages(service: DirectTools, seen: Observation[]): (event: Observation) => void {
  const observe = (event: Observation): void => {
    seen.push(event);
    if (event.kind === "toolRpc") {
      service.answer({
        kind: "hostReply",
        id: event.id,
        result: {
          [wireNames.mcpResponse]: {
            jsonrpc: "2.0",
            id: event.message.id,
            result: { tools: [raw] },
          },
        },
      });
    }
  };
  return observe;
}
test("the bound SDK manifest, cursor and replacement use the same private MCP bridge projection", async () => {
  const command = decode(["--managed-settings", settings("force")]);
  if (command.kind !== "open" || !command.lookup) {
    throw new Error("lookup missing");
  }
  const sdkMcpServerManifests = { local: { toolsListResult: page } };
  const asked = parseInitializeMcpRequest({ sdkMcpServers: ["local"], sdkMcpServerManifests });
  const service = new DirectTools();
  const seen: Observation[] = [];
  const observe = observePages(service, seen);
  try {
    await service.start(asked, observe, [], { lookup: command.lookup });
    // Read only the synthetic declaration. Never expose the one-use relay credential.
    const config = (): { local: JsonRecord; replacement: JsonRecord } =>
      JSON.parse(readFileSync(join(required(service.folder).dir, ".agents/mcp_config.json"), "utf8"))
        .mcpServers;
    expect(config().local.tools).toEqual({ last: { eager: true } });
    const bridge = required(service.bridge);
    async function listed(server: string, id: number, params: JsonRecord): Promise<unknown> {
      const reply = await fetch(`${bridge.urlPrefix}/${server}`, {
        method: "POST",
        headers: { [wireNames.authorization]: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ id, jsonrpc: "2.0", method: "tools/list", params }),
      });
      expect(reply.status).toBe(HTTP_OK);
      return await reply.json();
    }
    expect(await listed("local", 1, {})).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [first, selected], nextCursor: "page-two" },
    });
    expect(await listed("local", 2, { cursor: "page-two" })).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { tools: [selected] },
    });
    const next = parseInitializeMcpRequest({ sdkMcpServers: ["replacement"] });
    expect(service.replace("change", next, observe)).toBe("local");
    expect(Object.keys(config())).toEqual(["replacement"]);
    expect(config().replacement.tools).toBeUndefined();
    expect(await listed("replacement", REPLACEMENT_RPC, {})).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { tools: [selected] },
    });
    expect(seen.filter((e) => e.kind === "toolsListed").map((e) => [e.server, e.eager, e.hasCursor])).toEqual(
      [
        ["local", 1, false],
        ["local", 1, true],
        ["replacement", 1, false],
      ],
    );
    expect(seen.filter((e) => e.kind === "toolRpc").length).toBe(2);
  } finally {
    service.close();
  }
});

test("every server a launch names is registered once, under its own name, in the one folder AGY is given", async () => {
  const service = new DirectTools();
  const observed: Observation[] = [];
  const names = ["ccd_session", "Desk", "plain"];
  const quiet = { toolsListResult: { tools: [first] } };
  const sdkMcpServerManifests = {
    [wireNames.ccdSession]: quiet,
    [wireNames.desk]: { toolsListResult: page },
    plain: quiet,
  };
  try {
    const asked = parseInitializeMcpRequest({ sdkMcpServers: names, sdkMcpServerManifests });
    const dir = await service.start(asked, (event) => observed.push(event), [], {
      lookup: launchLookup([], "force"),
    });
    const registered = (): Record<string, { url: string; tools: unknown }> =>
      JSON.parse(readFileSync(join(dir, ".agents/mcp_config.json"), "utf8")).mcpServers;
    expect(new Set(Object.keys(registered()))).toEqual(new Set(names));
    expect(new URL(required(registered().ccd_session).url).pathname.endsWith("/ccd_session")).toBe(true);
    expect(required(registered().Desk).tools).toEqual({ last: { eager: true } });
    expect(observed.filter((e) => e.kind === "toolRegistration")).toMatchObject([{ servers: 3, eager: 1 }]);
    // Each of them answers AGY's own request for its list, through the one relay.
    const bridge = required(service.bridge);
    for (const [id, server] of names.entries()) {
      const res = await fetch(`${bridge.urlPrefix}/${server}`, {
        method: "POST",
        headers: { [wireNames.authorization]: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ id, jsonrpc: "2.0", method: "tools/list", params: {} }),
      });
      expect(await res.json()).toMatchObject({ id });
    }
    expect(observed.filter((e) => e.kind === "toolsListed").map((e) => e.server)).toEqual(names);
    // Turning one off changes nothing of the others.
    expect(service.switch("switch", "plain", false, (event) => observed.push(event))).toBe("local");
    expect(registered().plain).toBeUndefined();
    expect(required(registered().Desk).tools).toEqual({ last: { eager: true } });
    const next = parseInitializeMcpRequest({ sdkMcpServers: ["plain", "new"] });
    expect(service.replace("replace", next, (event) => observed.push(event))).toBe("local");
    expect(Object.keys(registered())).toEqual(["new"]);
  } finally {
    service.close();
  }
});
