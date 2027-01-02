import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { AGY_PLUGINS } from "../../adapters/agy-state/agy-paths.policy.ts";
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
const { join, mkdirSync, readdirSync, readFileSync, rmSync, temporary }: typeof fixture = fixture;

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
  expect(
    decode([], undefined, { settings: { env: { [wireNames.nativeOther]: "unrelated" } } }).kind,
  ).not.toEqual("open");
  expect(decode([], undefined, { managedSettings: { permissions: { allow: ["all"] } } }).kind).not.toEqual(
    "open",
  );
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
  if (command.kind !== "open" || !command.tools || !command.lookup) {
    throw new Error("lookup missing");
  }
  const service = new DirectTools();
  const seen: Observation[] = [];
  const observe = observePages(service, seen);
  try {
    await service.start(command.tools, observe, [], { lookup: command.lookup });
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
    expect(service.replace("change", ["replacement"], observe)).toBe("local");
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

async function early(
  service: DirectTools,
  home: string,
): Promise<{
  dir: string;
  names: string[];
  namespace: string[];
  registered(folder: string): Record<string, { url: string; tools: unknown }>;
  observed: Observation[];
  readyCount(): number;
}> {
  const plugins = join(home, AGY_PLUGINS);
  const namespace = ["/usr/bin/bwrap"];
  const observed: Observation[] = [];
  const names = ["ccd_session", "Desk", "plain"];
  const quiet = { toolsListResult: { tools: [first] } };
  const manifests = {
    [wireNames.ccdSession]: quiet,
    [wireNames.desk]: { toolsListResult: page },
    plain: quiet,
  };
  mkdirSync(plugins, { recursive: true });
  const signal = { count: 0 };
  const dir = await service.start({ names, manifests }, (event) => observed.push(event), [], {
    lookup: launchLookup([], "force"),
    terminal: {
      home,
      namespace,
      listed: () => {
        signal.count += 1;
      },
    },
  });
  const registered = (folder: string): Record<string, { url: string; tools: unknown }> =>
    JSON.parse(readFileSync(join(folder, "mcp_config.json"), "utf8")).mcpServers;
  return { dir, names, namespace, registered, observed, readyCount: (): number => signal.count };
}
test("startup keeps ccd names stable, scopes early lists and leaves unrelated SDK tools on their original path", async () => {
  const home = temporary("seatd-early-");
  const service = new DirectTools();
  try {
    const plugins = join(home, AGY_PLUGINS);
    const { dir, names, namespace, registered, observed, readyCount } = await early(service, home);
    expect(namespace.filter((x) => x === "--tmp-overlay")).toHaveLength(1);
    expect(readdirSync(plugins)).toEqual([]);
    const group = (prefix: string): Record<string, { url: string; tools: unknown }> =>
      registered(required(namespace[namespace.indexOf(join(plugins, prefix)) - 1]));
    expect(Object.keys(registered(join(dir, ".agents")))).toEqual(["plain"]);
    expect(Object.keys(group("ccd"))).toEqual(["session"]);
    expect(new URL(required(group("ccd").session).url).pathname.endsWith("/ccd_session")).toBe(true);
    expect(required(group("seatd-desktop").Desk).tools).toEqual({ last: { eager: true } });
    expect(names.map((name) => service.catalogName(name))).toEqual([
      "ccd_session",
      "seatd-desktop_Desk",
      "plain",
    ]);
    const bridge = required(service.bridge);
    for (const [id, server] of ["plain", "Desk", "Desk", "ccd_session"].entries()) {
      expect(service.awaitingLists()).toBe(true);
      const res = await fetch(`${bridge.urlPrefix}/${server}`, {
        method: "POST",
        headers: { [wireNames.authorization]: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ id, jsonrpc: "2.0", method: "tools/list", params: {} }),
      });
      expect(await res.json()).toMatchObject({ id });
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(readyCount()).toBe(1);
    expect(service.awaitingLists()).toBe(false);
    expect(observed.filter((e) => e.kind === "toolRegistration")).toMatchObject([{ early: 2, eager: 1 }]);
    expect(service.replace("replace", ["plain", "new"], (event) => observed.push(event))).toBe("local");
    expect(Object.keys(group("ccd"))).toEqual([]);
    expect(Object.keys(group("seatd-desktop"))).toEqual([]);
    expect(Object.keys(registered(join(dir, ".agents")))).toEqual(["new", "plain"]);
  } finally {
    service.close();
    rmSync(home, { recursive: true, force: true });
  }
});
