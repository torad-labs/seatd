import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { parseInitializeMcpRequest } from "../../acp/acp-mcp.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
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
  // What else a request holds is neither refused nor passed on.
  expect(decodeLine(status("more", { extra: secret }))).toEqual({
    id: "more",
    kind: "boundary",
    intent: "mcp.status",
  });
  for (const invalid of [
    { [desktopKeys.withConfigErrors]: secret },
    { [desktopKeys.withConfigErrors]: null },
  ]) {
    expect(decodeLine(status("bad", invalid))).toEqual({ kind: "invalid", id: "bad" });
  }
});
test("catalog status projects tools and journals only the operation and optional boolean", async () => {
  const s = scene();
  try {
    const asked = parseInitializeMcpRequest({ sdkMcpServers: ["local", "pending"] });
    Object.assign(s.wall.tools, { asked });
    const tool = { name: "read", description: "Read" };
    await Bun.write(
      fixture.join(s.dir, "mcp", "local", "read.json"),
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
    // Before AGY is opened there is no profile to read a catalog from.
    Object.assign(s.wall, { profile: "" });
    expect(await s.bound.read(status("unavailable", {}))).toBe("separate_interface");
    const bad = { extra: secret, [desktopKeys.withConfigErrors]: secret };
    expect(await s.bound.read(status("bad", bad))).toBe("invalid");
    const other = (name: string): string =>
      JSON.stringify(controlRequest(`other-${name}`, name, { serverName: secret }));
    expect(await s.bound.read(other(desktopKeys.channelEnable))).toBe("unverified");
    // No server of this session has that name.
    expect(await s.bound.read(other(desktopKeys.mcpReconnect))).toBe("unavailable");
    const rows = s.db
      .query("select data from exchange where operation='boundary' and phase='attempt' order by seq")
      .values();
    expect(rows.map(([details]) => JSON.parse(String(details)))).toEqual([
      ...queries.map(({ details }) => ({ intent: "mcp.status", ...details })),
      { intent: "mcp.status" },
      { intent: "mcp.enable_channel", fieldCount: 2 },
    ]);
    expect(JSON.stringify([s.frames, s.db.query("select * from exchange").values()])).not.toContain(secret);
  } finally {
    await s.close();
  }
});
