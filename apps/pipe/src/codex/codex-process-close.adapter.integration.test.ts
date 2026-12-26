import { expect, test } from "bun:test";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { bytesOfReadable, linesOfBytes } from "../acp/acp-files.adapter.ts";
import { startCodexProcess } from "./codex-process.adapter.ts";
import { type CodexProcess, closeCodexProcess } from "./codex-process-io.adapter.ts";

/*
 * Integration tests for `codex-process.adapter.ts`: SIGTERM-to-SIGKILL escalation when closing a wedged
 * `codex app-server` subprocess, and stderr logging when persisting the Codex session map fails.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const FAST_KILL_GRACE_MS = 50;
const SIGTERM_TRAP_PROGRAM = `process.on("SIGTERM", () => {});
console.log(JSON.stringify({ jsonrpc: "2.0", method: "ready", params: {} }));
setInterval(() => {}, 10_000);
`;
const MINIMAL_CODEX_PROGRAM = `const receive = console[Symbol.asyncIterator]();
const send = (message) => console.log(JSON.stringify(message));
for (;;) {
  const next = await receive.next();
  if (next.done) break;
  const message = JSON.parse(next.value);
  if (message.method === "thread/start") {
    send({ jsonrpc: "2.0", id: message.id, result: { thread: { id: "thread-1" } } });
  } else if (message.method === "turn/start") {
    send({ jsonrpc: "2.0", id: message.id, result: { turn: { id: "turn-1" } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress", items: [] } } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
  } else if (message.id !== undefined) {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
}
`;

test("closing a wedged codex subprocess escalates from SIGTERM to SIGKILL", async () => {
  const home = `/tmp/seatd-codex-kill-${crypto.randomUUID()}`;
  const binary = `${home}/codex-stub`;
  await Bun.write(binary, `#!${process.execPath}\n${SIGTERM_TRAP_PROGRAM}`);
  expect(await Bun.spawn(["chmod", "0700", binary]).exited).toBe(0);
  const children = new Set<CodexProcess>();
  const env = Object.fromEntries([
    ["PATH", process.env.PATH ?? "/usr/bin:/bin"],
    ["HOME", home],
  ]);
  try {
    const started = startCodexProcess(
      { cwd: home, launch: parseClaudeArgs([]), mcpServers: [], desktopServers: [] },
      {
        binary,
        env,
        children,
        closeKillGraceMs: FAST_KILL_GRACE_MS,
      },
    );
    expect(started.connection).toBeDefined();
    const [child] = [...children];
    if (child === undefined) {
      throw new Error("expected spawned codex child");
    }
    const incoming = started.connection?.incoming()[Symbol.asyncIterator]();
    const ready = await incoming?.next();
    expect(ready?.done).toBe(false);
    started.connection?.close();
    closeCodexProcess(child, { killGraceMs: FAST_KILL_GRACE_MS });
    await started.connection?.exited;
    expect(child.signalCode).toBe("SIGKILL");
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
    await Bun.spawn(["rm", "-rf", home]).exited;
  }
});

test("logs session-map write errors to stderr instead of dropping them silently", async () => {
  const home = `/tmp/seatd-codex-map-err-${crypto.randomUUID()}`;
  const binary = `${home}/codex`;
  await Bun.write(binary, `#!${process.execPath}\n${MINIMAL_CODEX_PROGRAM}`);
  expect(await Bun.spawn(["chmod", "0700", binary]).exited).toBe(0);
  // Pre-create the session-map target path as a directory so atomic replace fails with EISDIR.
  const blockingDir = `${home}/.claude/sessions/codex-map-maperr.json`;
  expect(await Bun.spawn(["mkdir", "-p", blockingDir]).exited).toBe(0);
  const env = Object.fromEntries([
    ["HOME", home],
    ["PATH", process.env.PATH ?? "/usr/bin:/bin"],
  ]);
  const bridge = Bun.spawn(
    [process.execPath, PIPE, "--codex", `--codex-bin=${binary}`, "--session-id=maperr"],
    {
      cwd: home,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    const stderrPromise = new Response(bridge.stderr).text();
    const stdoutLines = linesOfBytes(bytesOfReadable(bridge.stdout));
    bridge.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`);
    await bridge.stdin.flush();
    await bridge.stdin.end();
    const frames: string[] = [];
    for await (const line of stdoutLines) {
      frames.push(line);
    }
    expect(await bridge.exited).toBe(0);
    const stderr = await stderrPromise;
    expect(frames.some((line) => line.includes('"type":"result"'))).toBe(true);
    expect(stderr).toContain("could not save the session map for maperr");
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) {
      bridge.kill("SIGKILL");
      await bridge.exited;
    }
    await Bun.spawn(["rm", "-rf", home]).exited;
  }
});
