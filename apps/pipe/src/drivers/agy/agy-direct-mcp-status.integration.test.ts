import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { MCP_CONFIG } from "../../adapters/agy-state/agy-paths.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { TerminalCatalog } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { desktopKeys } from "../../translators/desktop-keys.policy.ts";
import { controlRequest } from "../../translators/desktop-wire.policy.ts";
import { decodeLine } from "./_desktop-stdio.adapter.ts";
import { type OwnershipScene, scene } from "./_ownership-scene.adapter.ts";

const secret = crypto.randomUUID();
const queries = [
  { id: "absent", options: {}, details: {} },
  {
    id: "yes",
    options: { [desktopKeys.withConfigErrors]: true },
    details: { shouldIncludeConfigErrors: true },
  },
  {
    id: "no",
    options: { [desktopKeys.withConfigErrors]: false },
    details: { shouldIncludeConfigErrors: false },
  },
] as const;
function status(id: string, options: JsonRecord): string {
  return JSON.stringify(controlRequest(id, "mcp_status", options));
}
test("only the optional typed config error choice crosses the status boundary", () => {
  for (const { id, options, details } of queries) {
    expect(decodeLine(status(id, options))).toEqual({
      id,
      kind: "boundary",
      intent: "mcp.status",
      ...details,
    });
  }
  for (const invalid of [
    { extra: secret },
    { [desktopKeys.withConfigErrors]: secret },
    { [desktopKeys.withConfigErrors]: null },
  ]) {
    expect(decodeLine(status("bad", invalid))).toEqual({ kind: "invalid", id: "bad" });
  }
});
test("catalog status projects tools and journals only the operation and optional boolean", async () => {
  const s = scene();
  try {
    const catalog = new TerminalCatalog(s.dir, [], s.dir);
    s.wall.catalog = catalog;
    await s.wall.tools.start({ names: ["local", "pending"], manifests: {} }, () => undefined);
    const tool = { name: "read", description: "Read" };
    await Bun.write(
      fixture.join(catalog.path, "local", "read.json"),
      JSON.stringify({ ...tool, token: secret }),
    );
    const mcpServers = [
      { name: "local", status: "connected", scope: "dynamic", tools: [tool] },
      { name: "pending", status: "pending", scope: "dynamic" },
    ];
    for (const { id, options } of queries) {
      expect(await s.bound.read(status(id, options))).toBe("local");
      expect(s.frames.at(-1)).toMatchObject({
        response: { [wireNames.requestId]: id, subtype: "success", response: { mcpServers } },
      });
    }
    Object.assign(s.wall, { catalog: undefined });
    expect(await s.bound.read(status("unavailable", {}))).toBe("separate_interface");
    expect(await s.bound.read(status("bad", { extra: secret }))).toBe("invalid");
    expect(
      await s.bound.read(JSON.stringify(controlRequest("other", "mcp_reconnect", { serverName: secret }))),
    ).toBe("unverified");
    const rows = s.db
      .query("select data from exchange where operation='boundary' and phase='attempt' order by seq")
      .values();
    expect(rows.map(([details]) => JSON.parse(String(details)))).toEqual([
      ...queries.map(({ details }) => ({ intent: "mcp.status", ...details })),
      { intent: "mcp.status" },
      { intent: "mcp.reconnect", fieldCount: 2 },
    ]);
    expect(JSON.stringify([s.frames, s.db.query("select * from exchange").values()])).not.toContain(secret);
  } finally {
    await s.close();
  }
});

async function configureConnectorScene(s: OwnershipScene): Promise<void> {
  const profileDir = fixture.join(s.dir, "profile");
  fixture.mkdirSync(profileDir, { recursive: true });
  fixture.mkdirSync(fixture.join(s.dir, "config"), { recursive: true });
  fixture.writeFileSync(
    fixture.join(s.dir, MCP_CONFIG),
    JSON.stringify({
      mcpServers: {
        "user-brain": { serverUrl: `https://example.invalid/${secret}` },
        "shared-ext": { command: "ignored-in-favor-of-desktop" },
      },
    }),
  );
  const catalog = new TerminalCatalog(profileDir, [], s.dir);
  s.wall.catalog = catalog;
  s.wall.profile = profileDir;
  await s.wall.tools.start({ names: ["desk"], manifests: {} }, () => undefined);
  await Bun.write(
    fixture.join(catalog.path, "desk", "draw.json"),
    JSON.stringify({
      name: "draw",
      description: "Draw widget",
      _meta: { ui: { resourceUri: "ui://desk/widget" } },
    }),
  );
}

test("stateless connectors support external servers, user scope, toggle and reconnect from disk", async () => {
  const s = scene();
  try {
    await configureConnectorScene(s);
    const setExternal = controlRequest("set-ext", "mcp_set_servers", {
      servers: {
        desk: { type: "sdk" },
        "shared-ext": { type: "http", url: `https://example.invalid/${secret}` },
      },
    });
    expect(await s.bound.read(JSON.stringify(setExternal))).toBe("local");
    expect(await s.bound.read(status("st-1", {}))).toBe("local");
    expect(s.frames.at(-1)).toMatchObject({
      response: {
        [wireNames.requestId]: "st-1",
        subtype: "success",
        response: {
          mcpServers: [
            {
              name: "desk",
              status: "connected",
              scope: "dynamic",
              tools: [{ name: "draw", _meta: { ui: { resourceUri: "ui://desk/widget" } } }],
            },
            { name: "shared-ext", status: "pending", scope: "dynamic", config: { type: "http" } },
            { name: "user-brain", status: "pending", scope: "user", config: { type: "http" } },
          ],
        },
      },
    });
    const disable = controlRequest("off", "mcp_toggle", { serverName: "desk", enabled: false });
    expect(await s.bound.read(JSON.stringify(disable))).toBe("local");
    expect(s.wall.tools.serves("desk")).toBe(false);
    const enable = controlRequest("on", "mcp_toggle", { serverName: "desk", enabled: true });
    expect(await s.bound.read(JSON.stringify(enable))).toBe("local");
    expect(s.wall.tools.serves("desk")).toBe(true);
    expect(
      await s.bound.read(JSON.stringify(controlRequest("rec", "mcp_reconnect", { serverName: "desk" }))),
    ).toBe("local");
    expect(
      await s.bound.read(
        JSON.stringify(controlRequest("rec-user", "mcp_reconnect", { serverName: "user-brain" })),
      ),
    ).toBe("scope_mismatch");
    expect(JSON.stringify([s.frames, s.db.query("select * from exchange").values()])).not.toContain(secret);
  } finally {
    await s.close();
  }
});
