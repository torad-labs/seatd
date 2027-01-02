import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { TerminalCatalog } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { desktopKeys } from "../../translators/desktop-keys.policy.ts";
import { controlRequest } from "../../translators/desktop-wire.policy.ts";
import { decodeLine } from "./_desktop-stdio.adapter.ts";
import { scene } from "./_ownership-scene.adapter.ts";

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
    Object.assign(s.wall.tools, { names: ["local", "pending"] });
    const tool = { name: "read", description: "Read" };
    await Bun.write(
      fixture.join(catalog.path, "local", "read.json"),
      JSON.stringify({ ...tool, token: secret }),
    );
    const mcpServers = [
      { name: "local", status: "connected", tools: [tool] },
      { name: "pending", status: "pending" },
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
