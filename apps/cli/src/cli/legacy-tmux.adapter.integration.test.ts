import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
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
  rmSync(socketFile, { force: true });
}

const ownedServers = new Set<string>();
afterAll(() => {
  for (const socket of ownedServers) {
    stopServer(socket);
    ownedServers.delete(socket);
  }
});

async function legacy(
  socket: string,
  args: readonly string[],
): Promise<{ readonly code: number; readonly replies: unknown[] }> {
  const lines: string[] = [];
  const code = await runSeatd({
    argv: ["legacy", "--json"],
    environment: {
      env: Object.fromEntries([["PATH", SEARCH_PATH]]),
      cwd: "/tmp",
      isStdinTty: false,
      readStdin: async (): Promise<string> => JSON.stringify({ socket, args }),
      output: {
        out: (line: string): void => {
          lines.push(line);
        },
        err: (): void => undefined,
      },
    },
  });
  return { code, replies: lines.map((line: string): unknown => JSON.parse(line)) };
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

/** `seatd legacy` run with `SEATD_LEGACY_TMUX_BIN` naming `program` and `env` beside it, and the request on stdin. */
async function legacyThrough(
  program: string,
  input: { readonly request: string; readonly env: readonly (readonly [string, string])[] },
): Promise<{ readonly code: number; readonly replies: unknown[] }> {
  const lines: string[] = [];
  const code = await runSeatd({
    argv: ["legacy", "--json"],
    environment: {
      env: Object.fromEntries([["PATH", "/usr/bin:/bin"], ["SEATD_LEGACY_TMUX_BIN", program], ...input.env]),
      cwd: "/tmp",
      isStdinTty: false,
      readStdin: (): Promise<string> => Promise.resolve(input.request),
      output: {
        out: (line: string): void => {
          lines.push(line);
        },
        err: (): void => undefined,
      },
    },
  });
  return { code, replies: lines.map((line: string): unknown => JSON.parse(line)) };
}

test("tmux gets the caller's environment without seatd's credentials, which a server it starts would hand every pane", async () => {
  const printed = await legacyThrough("/usr/bin/env", {
    request: JSON.stringify({ args: [] }),
    env: [
      ["HOME", "/home/someone"],
      ["SEATD_SEAT_TOKEN", "seat-secret"],
      ["TORAD_SEAT_TOKEN", "legacy-secret"],
    ],
  });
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
  const printed = await legacyThrough("/bin/echo", {
    request: JSON.stringify({ args: ["ls"], socket: null }),
    env: [],
  });
  expect(printed.replies).toEqual([
    { ok: true, command: "legacy", result: { code: 0, err: "", out: "ls\n" } },
  ]);
});
