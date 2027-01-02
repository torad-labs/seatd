import { expect, test } from "bun:test";
import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import { parseAcpBridgeConfig } from "../../acp/acp-bridge-config.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { AGY_PLUGINS, AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { TerminalCatalog } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import { hasLinuxTerminal } from "../../composition/platform.ts";
import { desktopSession } from "../../stream/direct-pipe.adapter.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { session } from "../../translators/_desktop-samples.ts";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { terminalFrame } from "../../translators/desktop-terminal.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { project, received } from "./_desktop-stdio.adapter.ts";
import { desktopOwner, mountSdkBundle } from "./agy-owner.adapter.ts";

const { existsSync, join, mkdirSync, readFileSync, rmSync, temporary, writeFileSync }: typeof fixture =
  fixture;

test("cooperative termination never asserts cancellation", () => {
  const response = terminalFrame(
    { sessionId: "session", uuid: () => "typed" },
    { kind: "terminal", id: "stop", status: "stopped", result: { termination: "custom_hook" } },
  );
  expect(
    project([
      { kind: "terminal", id: "stop", status: "stopped", result: { termination: "custom_hook" } },
    ]).filter((frame) => frame.type === "result"),
  ).toMatchObject([{ type: "result", [wireNames.userMessageUuid]: "stop", [wireNames.isError]: true }]);
  expect(response.user_message_uuid).toBe("stop");
  expect(response.stop_reason).toBeUndefined();
  expect(response.is_error).toBe(true);
});

function isolatedCommand(home: string, namespace: string[]): Bun.Subprocess<"ignore", "ignore", "pipe"> {
  return Bun.spawn({
    cmd: [
      ...namespace,
      "/bin/sh",
      "-c",
      `set -eu; cd "$HOME/${AGY_PROFILE}"; printf private > settings.json; mkdir mcp/isolated; printf "%s" "$TOOL" > mcp/isolated/last.json; printf ok > brain/marker`,
    ],
    cwd: home,
    env: {
      [wireNames.home]: home,
      [wireNames.nativePath]: "/usr/bin:/bin",
      [wireNames.tool]: JSON.stringify({ name: "last", description: "complete" }),
    },
    stdout: "ignore",
    stderr: "pipe",
  });
}

function standardInput(): string[] {
  const input = [
    "--stands-in-for=/test/claude",
    "--model",
    "claude-antigravity--gem-helium",
    "--effort",
    "low",
  ];
  return input;
}
if (hasLinuxTerminal() && existsSync("/usr/bin/bwrap")) {
  test("managed entry without a wire flag, real private overlay and unchanged native preferences", async () => {
    const home = temporary("seatd-standard-");
    const before = Bun.env.HOME;
    const folder = join(home, AGY_PROFILE);
    const settings = join(folder, "settings.json");
    const library = join(home, ".local/lib/seatd/libseatd_screen.so");
    const cwd = process.cwd();
    const authorize = JSON.stringify({ trustedWorkspaces: [cwd] });
    try {
      for (const dir of ["brain", "conversations", "mcp"]) {
        mkdirSync(join(folder, dir), { recursive: true });
      }
      mkdirSync(join(home, ".local/lib/seatd"), { recursive: true });
      // Selector only. No library loaded, no real configuration or account.
      writeFileSync(library, "");
      Bun.env.HOME = home;
      writeFileSync(settings, JSON.stringify({ trustedWorkspaces: [] }));
      const input = standardInput();
      const config = parseAcpBridgeConfig(input);
      const launch = parseClaudeArgs(config.restArgv, { fallbackVersion: "2.1.358" });
      expect(desktopOwner(config, launch)).toBeUndefined();
      expect(JSON.parse(readFileSync(settings, "utf8")).trustedWorkspaces).toEqual([]);
      writeFileSync(settings, authorize);
      expect(desktopOwner(parseAcpBridgeConfig([]), launch)).toBeUndefined();
      for (const transport of ["direct", "record", "interactive", "desktop"]) {
        expect(
          desktopOwner(parseAcpBridgeConfig([`--agy-wire=${transport}`, ...input]), launch),
        ).toBeUndefined();
      }
      const route = required(desktopOwner(config, launch));
      expect(route.folder).toBe(folder);
      expect(route.namespace[0]).toBe("/usr/bin/bwrap");
      expect(desktopOwner(config, { ...launch, permissionMode: "plan" })?.mode).toBe("plan");
      expect(desktopOwner(config, { ...launch, resume: "unknown" })).toBeUndefined();
      const catalog = new TerminalCatalog(folder, route.namespace, join(home, "address"));
      try {
        const agent = isolatedCommand(home, route.namespace);
        const errors = await new Response(agent.stderr).text();
        expect({ code: await agent.exited, errors }).toEqual({ code: 0, errors: "" });
        expect(readFileSync(settings, "utf8")).toBe(authorize);
        expect(readFileSync(join(folder, "brain", "marker"), "utf8")).toBe("ok");
        expect(existsSync(join(folder, "mcp/isolated"))).toBe(false);
        expect(catalog.rows(["isolated", "unknown"])).toEqual([
          { name: "isolated", status: "connected", tools: [{ name: "last", description: "complete" }] },
          { name: "unknown", status: "pending" },
        ]);
      } finally {
        catalog.close();
      }
    } finally {
      if (before === undefined) {
        Bun.env.HOME = undefined;
      } else {
        Bun.env.HOME = before;
      }
      rmSync(home, { recursive: true, force: true });
    }
  });
  test("MCP bootstrap uses an isolated child mount without touching the plugin directory", async () => {
    const dir = temporary("seatd-root-");
    try {
      const plugins = join(dir, AGY_PLUGINS);
      const source = join(dir, "relay");
      mkdirSync(join(plugins, "existing"), { recursive: true });
      mkdirSync(join(source, ".agents"), { recursive: true });
      writeFileSync(join(source, ".agents/mcp_config.json"), '{"mcpServers":{}}', { mode: 0o600 });
      expect(mountSdkBundle(source, dir, [])).toBeUndefined();
      const ns = [
        "/usr/bin/bwrap",
        "--ro-bind",
        "/",
        "/",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--unshare-pid",
        "--die-with-parent",
      ];
      expect(mountSdkBundle(source, dir, ns)).toBeDefined();
      const child = Bun.spawn({
        cmd: [
          ...ns,
          "/bin/sh",
          "-c",
          `set -eu; cd "$HOME/${AGY_PLUGINS}"; test -d existing; test -r seatd-desktop/plugin.json; test -r seatd-desktop/mcp_config.json; ! test -w seatd-desktop/plugin.json`,
        ],
        cwd: plugins,
        env: { [wireNames.home]: dir, [wireNames.nativePath]: "/usr/bin:/bin" },
        stdout: "ignore",
        stderr: "pipe",
      });
      const errors = await new Response(child.stderr).text();
      expect({ code: await child.exited, errors }).toEqual({ code: 0, errors: "" });
      expect(existsSync(join(plugins, "seatd-desktop"))).toBe(false);
      expect(existsSync(join(plugins, "existing"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("resume preserves the original wire address through translator and response", () => {
  const launch = parseClaudeArgs(["--resume", session], { fallbackVersion: "2.1.358" });
  const native = crypto.randomUUID();
  const distinct = parseClaudeArgs(["--session-id", session, "--resume", native], {
    fallbackVersion: "2.1.358",
  });
  expect(desktopSession(distinct)).toBe(session);
  expect(distinct.resume).toBe(native);
  const sessionId = desktopSession(launch);
  expect(desktopSession(launch, "other")).toBe(session);
  expect(sessionId).toBe(session);
  const frames: JsonRecord[] = [];
  const endpoint = desktopOperations({ sessionId, uuid: () => crypto.randomUUID() }, (line) =>
    frames.push(JSON.parse(line)),
  );
  const id = crypto.randomUUID();
  const original = user(id, "Follow up");
  expect(endpoint.read(encodeDesktop(original))).toMatchObject({ kind: "submit", id });
  expect(endpoint.read(encodeDesktop({ ...original, session: crypto.randomUUID() })).kind).not.toBe("submit");
  endpoint.tell({ kind: "terminal", id, status: "success", result: { content: "visible" } });
  expect(received(frames).find((v) => v.type === "result")?.session_id).toBe(session);
});
test("assistant metadata uses only the current reply's planner, even after a model change", () => {
  const low = "gemini-helium-low";
  const after = "gemini-4-neon-low";
  const out: JsonRecord[] = [];
  const projection = desktopOperations({ sessionId: session, uuid: () => crypto.randomUUID() }, (line) =>
    out.push(JSON.parse(line)),
  );
  projection.tell({ kind: "ready", id: "open", model: low });
  projection.tell({ kind: "terminal", id: "first", status: "success", result: { response: "first" } });
  projection.tell({
    kind: "terminal",
    id: "later",
    status: "success",
    result: { response: "one", model: after },
  });
  projection.tell({ kind: "terminal", id: "without", status: "success", result: { response: "two" } });
  expect(received(out).filter((v) => v.type === "assistant")).toMatchObject([
    { message: { model: "" } },
    { message: { model: after } },
    { message: { model: "" } },
  ]);
});
