import { expect, test } from "bun:test";
import { runtimeEnvOf } from "../../acp/_acp-reconnect-scene.ts";
import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import { parseAcpBridgeConfig } from "../../acp/acp-bridge-config.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { catalogRows } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import { desktopSession } from "../../stream/direct-pipe.adapter.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { session } from "../../translators/_desktop-samples.ts";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { terminalFrame } from "../../translators/desktop-terminal.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { project, received } from "./_desktop-stdio.adapter.ts";
import { desktopOwner } from "./agy-owner.adapter.ts";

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

const PIPE = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
/** The pipe, asked for AGY's terminal by name in `home`, with nothing sent to it. */
async function askedByName(home: string): Promise<{ code: number; errors: string }> {
  const child = Bun.spawn({
    cmd: [process.execPath, PIPE, "--agy", "--agy-wire=interactive", `--agy-bin=${home}/uninstalled`],
    cwd: home,
    env: runtimeEnvOf(home),
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  await child.stdin.end();
  const errors = await new Response(child.stderr).text();
  return { code: await child.exited, errors };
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
interface ProfileHome {
  home: string;
  folder: string;
  settings: string;
  library: string;
  close(): void;
}
/** A home with AGY's profile and the screen library's place in it. Selector only: no library is loaded, and there
 * is no real configuration or account. */
function profileHome(): ProfileHome {
  const home = temporary("seatd-standard-");
  const before = Bun.env.HOME;
  const folder = join(home, AGY_PROFILE);
  const settings = join(folder, "settings.json");
  const library = join(home, ".local/lib/seatd/libseatd_screen.so");
  mkdirSync(join(folder, "brain"), { recursive: true });
  mkdirSync(join(home, ".local/lib/seatd"), { recursive: true });
  writeFileSync(library, "");
  writeFileSync(settings, JSON.stringify({ trustedWorkspaces: [] }));
  Bun.env.HOME = home;
  const close = (): void => {
    if (before === undefined) {
      Bun.env.HOME = undefined;
    } else {
      Bun.env.HOME = before;
    }
    rmSync(home, { recursive: true, force: true });
  };
  return { home, folder, settings, library, close };
}
test("a launch by Desktop, or one that asks for the terminal by name, runs AGY on the person's own profile", async () => {
  const { home, folder, settings, library, close } = profileHome();
  const cwd = process.cwd();
  const authorize = JSON.stringify({ trustedWorkspaces: [cwd] });
  try {
    const input = standardInput();
    const config = parseAcpBridgeConfig(input);
    const launch = parseClaudeArgs(config.restArgv, { fallbackVersion: "2.1.358" });
    // A folder AGY's settings do not name is trusted for the session alone, and nothing is saved.
    expect(desktopOwner(config, launch)).toEqual({ folder, library, trust: cwd });
    expect(JSON.parse(readFileSync(settings, "utf8")).trustedWorkspaces).toEqual([]);
    // A profile AGY has saved no settings in yet, as on a new machine, is run on the same way, and none are written.
    rmSync(settings);
    expect(desktopOwner(config, launch)).toEqual({ folder, library, trust: cwd });
    const fresh = await askedByName(home);
    expect({ code: fresh.code, hasJournal: fresh.errors.includes("private exchange journal ") }).toEqual({
      code: 0,
      hasJournal: true,
    });
    expect(existsSync(settings)).toBe(false);
    writeFileSync(settings, authorize);
    expect(desktopOwner(config, launch)).toEqual({ folder, library });
    // Asked for by name, it is the same profile, with or without Desktop's launch.
    for (const asked of [["--agy-wire=interactive", ...input], ["--agy-wire=interactive"]]) {
      expect(desktopOwner(parseAcpBridgeConfig(asked), launch)).toEqual({ folder, library });
    }
    expect(desktopOwner(config, { ...launch, permissionMode: "plan" })?.mode).toBe("plan");
    // AGY's own catalog in that profile is read as it is: what AGY listed, and nothing for a server it has not.
    mkdirSync(join(folder, "mcp/listed"), { recursive: true });
    writeFileSync(
      join(folder, "mcp/listed/last.json"),
      JSON.stringify({ name: "last", description: "complete", token: "unread" }),
    );
    expect(catalogRows(folder, ["listed", "unknown"])).toEqual([
      { name: "listed", status: "connected", tools: [{ name: "last", description: "complete" }] },
      { name: "unknown", status: "pending" },
    ]);
    // The program itself, started as its user starts it, runs there on a journal of its own.
    const ran = await askedByName(home);
    expect({ code: ran.code, hasJournal: ran.errors.includes("private exchange journal ") }).toEqual({
      code: 0,
      hasJournal: true,
    });
    expect(readFileSync(settings, "utf8")).toBe(authorize);
  } finally {
    close();
  }
});
test("with nothing to run AGY on, the terminal asked for by name is refused and no other way is tried", async () => {
  const { home, library, close } = profileHome();
  try {
    const input = standardInput();
    const config = parseAcpBridgeConfig(input);
    const launch = parseClaudeArgs(config.restArgv, { fallbackVersion: "2.1.358" });
    // Neither launched by Desktop nor asked for: no terminal. The ACP wires keep their own entry.
    expect(desktopOwner(parseAcpBridgeConfig([]), launch)).toBeUndefined();
    for (const transport of ["record", "desktop"]) {
      expect(
        desktopOwner(parseAcpBridgeConfig([`--agy-wire=${transport}`, ...input]), launch),
      ).toBeUndefined();
    }
    // A launch by Desktop that names a conversation AGY does not have keeps its existing entry.
    expect(desktopOwner(config, { ...launch, resume: "unknown" })).toBeUndefined();
    expect(() =>
      desktopOwner(parseAcpBridgeConfig(["--agy-wire=interactive"]), { ...launch, resume: "unknown" }),
    ).toThrow("--agy-wire=interactive found nothing to run AGY on");
    // The program itself says what is missing once the screen library is gone.
    rmSync(library);
    const refused = await askedByName(home);
    expect(refused.code).not.toBe(0);
    expect(refused.errors).toContain("--agy-wire=interactive found nothing to run AGY on");
  } finally {
    close();
  }
});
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
