import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";

import { endOwned, ownChild } from "./_acp-owned-processes.ts";
import { inboxKeyPath, peerFolder } from "./_acp-peer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));

afterAll(endOwned);

async function stopsOnSignal(
  signal: "SIGTERM" | "SIGHUP" | "SIGINT",
  options: {
    readonly shouldEndInput?: boolean;
  } = {},
): Promise<{ readonly isPublished: boolean; readonly remaining: readonly string[]; readonly code: number }> {
  const root = await peerFolder();
  const child = Bun.spawn({
    cmd: [process.execPath, PIPE, "--acp", "--acp-bin", "/bin/cat"],
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", root],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ]),
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  const end = ownChild(child);
  const record = `${root}/.claude/sessions/${child.pid}.json`;
  const socket = `${root}/cc-socks/${child.pid}.sock`;
  const key = inboxKeyPath(`${root}/.claude`, child.pid, socket);
  try {
    await waitUntil(() => peerPathExists(record));
    const isPublished = [socket, key, record].every(peerPathExists);
    if (options.shouldEndInput === true) {
      await child.stdin.end();
    }
    child.kill(signal);
    const code = await child.exited;
    return { isPublished, code, remaining: [socket, key, record].filter(peerPathExists) };
  } finally {
    end();
    await child.exited;
    await Bun.$`rm -rf ${root}`.quiet();
  }
}

const CLEAN_EXIT = { isPublished: true, remaining: [], code: 0 };

test("SIGTERM cleans up the peer socket, key, and record without stdin EOF", async () => {
  expect(await stopsOnSignal("SIGTERM")).toEqual(CLEAN_EXIT);
});

test("EOF and the immediate SIGTERM used for model switches share peer cleanup", async () => {
  expect(await stopsOnSignal("SIGTERM", { shouldEndInput: true })).toEqual(CLEAN_EXIT);
});

test("SIGHUP cleans up the peer socket, key, and record without stdin EOF", async () => {
  expect(await stopsOnSignal("SIGHUP")).toEqual(CLEAN_EXIT);
});

test("SIGINT cleans up the peer socket, key, and record without stdin EOF", async () => {
  expect(await stopsOnSignal("SIGINT")).toEqual(CLEAN_EXIT);
});
