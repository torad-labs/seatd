import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolveMcpLaunchInputs } from "./mcp-launch-files.adapter.ts";

const OWNER_ONLY = 0o600;
const PUBLIC_READ = 0o644;
const INLINE = '{"mcpServers":{"inline":{"command":"synthetic"}}}';
const HOSTED =
  '{"mcpServers":{"hosted":{"type":"http","url":"https://example.test/mcp","headers":{"authorization":"Bearer synthetic-fixture"}}}}';

test("reads file and inline MCP plans in order, refusing public files and symlinks", () => {
  const root = `/tmp/seatd-mcp-launch-${crypto.randomUUID()}`;
  mkdirSync(root);
  try {
    const path = `${root}/managed.json`;
    const alias = `${root}/alias.json`;
    writeFileSync(path, HOSTED, { mode: OWNER_ONLY });
    expect(resolveMcpLaunchInputs([INLINE, path])).toEqual([INLINE, HOSTED]);

    symlinkSync(path, alias);
    expect(() => resolveMcpLaunchInputs([alias])).toThrow("MCP launch config");
    writeFileSync(path, "invalid input with a synthetic secret");
    expect(() => resolveMcpLaunchInputs([path])).toThrow("expected a JSON mcpServers map");
    chmodSync(path, PUBLIC_READ);
    expect(() => resolveMcpLaunchInputs([path])).toThrow("MCP launch config");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
