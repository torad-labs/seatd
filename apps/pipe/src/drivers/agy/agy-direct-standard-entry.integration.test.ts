import { expect, test } from "bun:test";
import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import { recordField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import { fixture, homeEnv } from "../../adapters/host-files/_native-fixture.ts";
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
/** The pipe asked for AGY in `home`, with nothing sent to it. */
async function asked(home: string): Promise<{ code: number; errors: string }> {
  const child = Bun.spawn({
    cmd: [process.execPath, PIPE, "--agy", `--agy-bin=${home}/uninstalled`],
    cwd: home,
    env: homeEnv(home),
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  await child.stdin.end();
  const errors = await new Response(child.stderr).text();
  return { code: await child.exited, errors };
}
const LAUNCH = ["--model", "claude-antigravity--gem-helium", "--effort", "low"];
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
  const folder = join(home, AGY_PROFILE);
  const settings = join(folder, "settings.json");
  const library = join(home, ".local/lib/seatd/libseatd_screen.so");
  mkdirSync(join(folder, "brain"), { recursive: true });
  mkdirSync(join(home, ".local/lib/seatd"), { recursive: true });
  writeFileSync(library, "");
  writeFileSync(settings, JSON.stringify({ trustedWorkspaces: [] }));
  const close = (): void => rmSync(home, { recursive: true, force: true });
  return { home, folder, settings, library, close };
}
test("overlapping launches keep their own profile, screen library and workspace trust", async () => {
  const launch = parseClaudeArgs(LAUNCH, { fallbackVersion: "2.1.358" });
  const first = profileHome();
  const second = profileHome();
  const cwd = process.cwd();
  try {
    writeFileSync(first.settings, JSON.stringify({ trustedWorkspaces: [cwd] }));
    expect(desktopOwner(launch, first.home)).toEqual({ folder: first.folder, library: first.library });
    expect(desktopOwner(launch, second.home)).toEqual({
      folder: second.folder,
      library: second.library,
      trust: cwd,
    });
    rmSync(second.library);
    const [ran, refused] = await Promise.all([asked(first.home), asked(second.home)]);
    expect(ran.code).toBe(0);
    expect(refused.code).not.toBe(0);
    expect(refused.errors).toContain("found nothing to run AGY on");
    expect(() => desktopOwner(launch, second.home)).toThrow("found nothing to run AGY on");
    expect(desktopOwner(launch, first.home)).toEqual({ folder: first.folder, library: first.library });
  } finally {
    second.close();
    first.close();
  }
});
test("whatever a launch asks for, AGY runs on the person's own profile", async () => {
  const { home, folder, settings, library, close } = profileHome();
  const cwd = process.cwd();
  const authorize = JSON.stringify({ trustedWorkspaces: [cwd] });
  try {
    const launch = parseClaudeArgs(LAUNCH, { fallbackVersion: "2.1.358" });
    // A folder AGY's settings do not name is trusted for the session alone, and nothing is saved.
    expect(desktopOwner(launch, home)).toEqual({ folder, library, trust: cwd });
    expect(JSON.parse(readFileSync(settings, "utf8")).trustedWorkspaces).toEqual([]);
    // A profile AGY has saved no settings in yet, as on a new machine, is run on the same way, and none are written.
    rmSync(settings);
    expect(desktopOwner(launch, home)).toEqual({ folder, library, trust: cwd });
    const fresh = await asked(home);
    expect({ code: fresh.code, hasJournal: fresh.errors.includes("private exchange journal ") }).toEqual({
      code: 0,
      hasJournal: true,
    });
    expect(existsSync(settings)).toBe(false);
    writeFileSync(settings, authorize);
    expect(desktopOwner(launch, home)).toEqual({ folder, library });
    expect(desktopOwner({ ...launch, permissionMode: "plan" }, home).mode).toBe("plan");
    // Whatever else a launch asks for, it opens there. What AGY has no place for is named.
    const through = crypto.randomUUID();
    for (const [wanted, facts] of [
      [{ resume: "unknown" }, {}],
      [{ permissionMode: "bypassPermissions" }, { isUnasked: true }],
      [{ permissionMode: "dontAsk" }, { omitted: ["permissionMode.dontAsk"] }],
      [{ fork: { from: session, through: undefined } }, {}],
      [{ fork: { from: session, through } }, { omitted: ["resumeSessionAt"] }],
    ] as const) {
      expect(desktopOwner({ ...launch, ...wanted }, home)).toEqual({ folder, library, ...facts });
    }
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
    const ran = await asked(home);
    expect({ code: ran.code, hasJournal: ran.errors.includes("private exchange journal ") }).toEqual({
      code: 0,
      hasJournal: true,
    });
    expect(readFileSync(settings, "utf8")).toBe(authorize);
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
  endpoint.tell({ kind: "terminal", id, status: "success", result: { content: "visible" } });
  expect(received(frames).find((v) => v.type === "result")?.session_id).toBe(session);
  // AGY names the chat. Desktop is told by that name from then on, and a message it addressed before still counts.
  endpoint.tell({ kind: "nativeIdentity", id: native, conversation: native, model: "one" });
  endpoint.tell({ kind: "terminal", id, status: "success", result: { content: "visible" } });
  const shown = received(frames);
  expect(shown.slice(shown.findLastIndex((v) => v.subtype === "init"))).toMatchObject([
    { subtype: "init", [wireNames.sessionId]: native },
    { type: "result", [wireNames.sessionId]: native },
    { type: "command_lifecycle", state: "completed", [wireNames.sessionId]: native },
  ]);
  expect(endpoint.read(encodeDesktop({ ...original, session }))).toMatchObject({ kind: "submit", id });
});
test("an answer is one message: its words as they come, then the whole with the model that wrote it", () => {
  const after = "gemini-4-neon-low";
  const out: JsonRecord[] = [];
  const projection = desktopOperations({ sessionId: session, uuid: () => crypto.randomUUID() }, (line) =>
    out.push(JSON.parse(line)),
  );
  const contentBlock = { kind: "text", text: "one two", model: after } as const;
  projection.tell({ kind: "partial", id: "first", step: 1, text: "one", isFirst: true });
  projection.tell({ kind: "partial", id: "first", step: 1, text: " two", isFirst: false });
  projection.tell({ kind: "message", id: "chat", step: 1, contentBlock });
  projection.tell({ kind: "partialEnd", id: "first", step: 1 });
  projection.tell({ kind: "terminal", id: "first", status: "success", result: { response: "one two" } });
  const shown = received(out);
  expect(shown.map((v) => recordField(v, "event")?.type ?? v.type)).toEqual([
    "message_start",
    "content_block_start",
    "content_block_delta",
    "content_block_delta",
    "assistant",
    "content_block_stop",
    "message_delta",
    "message_stop",
    "result",
    "command_lifecycle",
  ]);
  const whole = recordField(
    shown.find((v) => v.type === "assistant"),
    "message",
  );
  expect(whole).toMatchObject({ model: after, content: [{ text: "one two" }] });
  expect(recordField(recordField(shown[0], "event"), "message")?.id).toBe(whole?.id);
});
