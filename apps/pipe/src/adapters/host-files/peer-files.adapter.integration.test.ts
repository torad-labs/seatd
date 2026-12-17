import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import { findPeerKey, peerPathExists, preparePeerFolder, writePeerKey } from "./peer-files.adapter.ts";

/*
 * Integration tests for `peer-files.adapter.ts` and `peer-key-files.adapter.ts`:
 * - `writePeerKey` atomically replaces private `0600` key files via exclusive temp + rename with zero leftover `.tmp`
 *   files, while refusing symlinks planted at the key path;
 * - `findPeerKey` prefers live-PID key files and reaps confirmed-dead-PID (`ESRCH`) stale key files, asking the host's
 *   own process signals whether a key's pid has any process.
 */

const PERMISSIONS_RANGE = 0o1000;
const PRIVATE_FILE = 0o600;
const PRIVATE_DIR = 0o700;
const scratchDirs: string[] = [];

/** The host's answer about a key file's pid, as the translator asks it. */
function host(): { readonly processes: ReturnType<typeof createProcessSignals> } {
  const facts = ofThisPlatform({ linux: createLinuxProcessFacts, darwin: createDarwinProcessFacts })();
  return { processes: createProcessSignals({ facts }) };
}

afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratchSessionsDir(): string {
  const dir = `/tmp/seatd-peer-files-test-${crypto.randomUUID()}`;
  scratchDirs.push(dir);
  preparePeerFolder(dir, { isRegistry: false });
  return dir;
}

async function deadPidOf(): Promise<number> {
  const child = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
  return child.pid;
}

test("writePeerKey atomically overwrites existing private keys via rename and leaves no temp files", async () => {
  const dir = scratchSessionsDir();
  const keyPath = `${dir}/${process.pid}.abc123.key`;

  writePeerKey(keyPath, "first-secret-token");
  const firstStat = statSync(keyPath);
  expect(firstStat.mode % PERMISSIONS_RANGE).toBe(PRIVATE_FILE);
  expect(await Bun.file(keyPath).json()).toEqual({ peerToken: "first-secret-token" });

  writePeerKey(keyPath, "second-secret-token");
  const secondStat = statSync(keyPath);
  expect(secondStat.mode % PERMISSIONS_RANGE).toBe(PRIVATE_FILE);
  expect(secondStat.ino).not.toBe(firstStat.ino);
  expect(await Bun.file(keyPath).json()).toEqual({ peerToken: "second-secret-token" });
  expect(readdirSync(dir).filter((name) => name.includes(".tmp"))).toEqual([]);
});

test("writePeerKey refuses a symlink at the key path and cleans up on rename failure", async () => {
  const dir = scratchSessionsDir();
  const target = `${dir}/untouched`;
  const linkPath = `${dir}/${process.pid}.link.key`;
  await Bun.write(target, "keep");
  symlinkSync(target, linkPath);

  expect(() => writePeerKey(linkPath, "replacement")).toThrow("private owned file");
  expect(await Bun.file(target).text()).toBe("keep");
  expect(readdirSync(dir).filter((name) => name.includes(".tmp"))).toEqual([]);

  const blockingDir = `${dir}/${process.pid}.dir.key`;
  mkdirSync(blockingDir, { mode: PRIVATE_DIR });
  expect(() => writePeerKey(blockingDir, "replacement")).toThrow("private owned file");
  expect(readdirSync(dir).filter((name) => name.includes(".tmp"))).toEqual([]);
});

test("findPeerKey prefers the live PID key and reaps confirmed dead PID key files", async () => {
  const dir = scratchSessionsDir();
  const suffix = ".deadbeef.key";
  const deadPid = await deadPidOf();
  const deadKeyPath = `${dir}/${deadPid}${suffix}`;
  const liveKeyPath = `${dir}/${process.pid}${suffix}`;

  writePeerKey(deadKeyPath, "stale-dead-token");
  writePeerKey(liveKeyPath, "fresh-live-token");

  expect(findPeerKey(dir, suffix, host())).toBe("fresh-live-token");
  expect(peerPathExists(deadKeyPath)).toBe(false);
  expect(peerPathExists(liveKeyPath)).toBe(true);
});

test("findPeerKey reaps a sole dead PID key file and returns undefined instead of poisoning receipts", async () => {
  const dir = scratchSessionsDir();
  const suffix = ".cafebabe.key";
  const deadPid = await deadPidOf();
  const deadKeyPath = `${dir}/${deadPid}${suffix}`;

  writePeerKey(deadKeyPath, "orphan-dead-token");

  expect(findPeerKey(dir, suffix, host())).toBeUndefined();
  expect(peerPathExists(deadKeyPath)).toBe(false);
});
