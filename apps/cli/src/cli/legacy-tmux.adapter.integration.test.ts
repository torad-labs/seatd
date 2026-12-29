import { afterAll, expect, test } from "bun:test";
import { sink } from "../commands/_messaging-run-fixtures.ts";
import { runSeatd } from "./seatd-run.service.ts";

/**
 * The folders the command searches: tmux's own, wherever this host keeps it (/usr/bin on Linux, Homebrew's folder on a
 * Mac), then the system's. The script tmux runs calls tmux again, under the same search.
 */
const SEARCH_PATH = [Bun.which("tmux")?.replace(/\/[^/]+$/u, ""), "/usr/bin", "/bin"]
  .filter((folder) => folder !== undefined)
  .join(":");

/** The environment the command gives tmux here, so a server of this file is found and stopped as it was started. */
const TMUX_ENVIRONMENT = Object.fromEntries([["PATH", SEARCH_PATH]]);

function tmuxOn(socket: string, command: readonly string[]): Bun.SyncSubprocess<"pipe", "pipe"> {
  return Bun.spawnSync(["tmux", "-L", socket, ...command], { env: TMUX_ENVIRONMENT });
}

/** Stops a server this file started, then removes its socket file, which tmux leaves in its folder when it exits. */
function stopServer(socket: string): void {
  const socketFile = tmuxOn(socket, ["display-message", "-p", "#{socket_path}"]).stdout.toString().trim();
  const stopped = tmuxOn(socket, ["kill-server"]);
  if (stopped.exitCode !== 0) {
    throw new Error(stopped.stderr.toString());
  }
  Bun.spawnSync(["rm", "-f", socketFile]);
}

const ownedServers = new Set<string>();
afterAll(() => {
  for (const socket of ownedServers) {
    stopServer(socket);
    ownedServers.delete(socket);
  }
});

/** `seatd legacy` run with `env`, and the request on stdin. */
async function legacyOf(
  request: string,
  env: readonly (readonly [string, string])[],
): Promise<{ readonly code: number; readonly replies: unknown[] }> {
  const { out, output } = sink();
  const code = await runSeatd({
    argv: ["legacy", "--json"],
    environment: {
      env: Object.fromEntries(env),
      cwd: "/tmp",
      isStdinTty: false,
      readStdin: (): Promise<string> => Promise.resolve(request),
      output,
    },
  });
  return { code, replies: out.map((line: string): unknown => JSON.parse(line)) };
}

/** With no program named, so the command finds `tmux` on the PATH by itself. */
function legacy(socket: string, args: readonly string[]): ReturnType<typeof legacyOf> {
  return legacyOf(JSON.stringify({ socket, args }), [["PATH", SEARCH_PATH]]);
}

// Existing live tmux seats must stay reachable while new launches move to the native daemon.
test("the explicit legacy command reaches only its named tmux server and preserves raw capture evidence", async () => {
  const socket = `seatd-legacy-${crypto.randomUUID()}`;
  const script = `printf 'legacy-evidence\\n'; tmux -L ${socket} wait-for -S ready; while IFS= read -r line; do printf '%s\\n' "$line"; done`;
  const started = await legacy(socket, ["new-session", "-d", "-s", "existing", "/bin/sh", "-c", script]);
  if (started.code === 0) {
    ownedServers.add(socket);
  }
  expect(started.code).toBe(0);
  expect((await legacy(socket, ["wait-for", "ready"])).code).toBe(0);
  const captured = await legacy(socket, ["capture-pane", "-p", "-t", "=existing:"]);
  expect(captured.replies).toEqual([
    {
      ok: true,
      command: "legacy",
      result: { code: 0, err: "", out: expect.stringContaining("legacy-evidence") },
    },
  ]);
  const missing = await legacy(socket, ["has-session", "-t", "=missing"]);
  expect(missing.replies).toEqual([
    expect.objectContaining({
      ok: false,
      command: "legacy",
      result: expect.objectContaining({ code: 1 }),
    }),
  ]);
  expect((await legacy(socket, ["has-session", "-t", "=existing"])).code).toBe(0);
});

test("tmux gets the caller's environment without seatd's credentials, which a server it starts would hand every pane", async () => {
  const printed = await legacyOf(JSON.stringify({ args: [] }), [
    ["PATH", "/usr/bin:/bin"],
    ["SEATD_LEGACY_TMUX_BIN", "/usr/bin/env"],
    ["HOME", "/home/someone"],
    ["SEATD_SEAT_TOKEN", "seat-secret"],
    ["TORAD_SEAT_TOKEN", "legacy-secret"],
  ]);
  expect(printed.code).toBe(0);
  expect(printed.replies).toEqual([
    {
      ok: true,
      command: "legacy",
      result: { code: 0, err: "", out: expect.stringContaining("HOME=/home/someone") },
    },
  ]);
  expect(JSON.stringify(printed.replies)).not.toContain("seat-secret");
  expect(JSON.stringify(printed.replies)).not.toContain("legacy-secret");
});

test("a null socket is no socket, as every other optional string of the protocol reads it", async () => {
  const printed = await legacyOf(JSON.stringify({ args: ["ls"], socket: null }), [
    ["PATH", "/usr/bin:/bin"],
    ["SEATD_LEGACY_TMUX_BIN", "/bin/echo"],
  ]);
  expect(printed.replies).toEqual([
    { ok: true, command: "legacy", result: { code: 0, err: "", out: "ls\n" } },
  ]);
});
