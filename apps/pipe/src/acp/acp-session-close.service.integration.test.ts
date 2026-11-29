import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { commandHook, settingsOf } from "./_acp-hooks-scene.ts";
import { startPeerSession } from "./_acp-peer-session-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { DiscoveredSkills } from "./acp.types.ts";
import type { HookRunOutcome } from "./acp-hook-edge.types.ts";
import { hookTableOf } from "./acp-hook-settings.policy.ts";

/*
 * Shutdown while a `reload_skills` scan is still reading: removing the record and closing the inbox never wait
 * on an unfinished read. The scan's reads are regular-file gated and bounded, so no local filesystem object can
 * hang one the way a stuck mount does; discovery itself is held open here instead, against the real inbox
 * socket, key and record files.
 */

// Shutdown gets this long to finish once asked, stuck scan or not.
const EXIT_WAIT_MS = 3000;

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

test("shutdown removes the socket, key and record while a reload_skills scan never finishes", async () => {
  const started = Promise.withResolvers<void>();
  const stuck = Promise.withResolvers<DiscoveredSkills>();
  const shutdown = Promise.withResolvers<void>();
  const world = await startPeerSession(process.pid, {
    shutdown: shutdown.promise,
    discovery: (): Promise<DiscoveredSkills> => {
      started.resolve();
      return stuck.promise;
    },
    trackRoot: (root: string): void => {
      roots.push(root);
    },
  });
  expect([world.socketPath, world.keyPath, world.recordPath].every(peerPathExists)).toBe(true);
  world.stdin.push(controlLine("reload-stuck", { subtype: "reload_skills" }));
  await started.promise;
  // What a signal does in the real process: ask the session to shut down.
  shutdown.resolve();
  const closed = await Promise.race([
    world.running.then(() => true),
    Bun.sleep(EXIT_WAIT_MS).then(() => false),
  ]);
  expect(closed).toBe(true);
  expect([world.socketPath, world.keyPath, world.recordPath].filter(peerPathExists)).toEqual([]);
});

test("the record, socket and key are gone before SessionEnd can hold shutdown open", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<HookRunOutcome>();
  const world = await startPeerSession(process.pid, {
    hooks: {
      table: hookTableOf(settingsOf([["SessionEnd", [commandHook("hold-session-end")]]])),
      runner: {
        openEnvFile: () => Promise.resolve(undefined),
        run: (): Promise<HookRunOutcome> => {
          started.resolve();
          return finish.promise;
        },
      },
    },
    trackRoot: (root: string): void => {
      roots.push(root);
    },
  });
  try {
    world.stdin.push(controlLine("init", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(world.harness.emitted, "init") !== undefined);
    expect([world.socketPath, world.keyPath, world.recordPath].every(peerPathExists)).toBe(true);
    world.stdin.end();
    await started.promise;
    expect([world.socketPath, world.keyPath, world.recordPath].filter(peerPathExists)).toEqual([]);
  } finally {
    world.stdin.end();
    finish.resolve({ exitCode: 0, stdout: "", stderr: "", isTimedOut: false });
    await world.running;
  }
});
