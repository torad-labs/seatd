import { afterAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { selfCommandOf } from "./pipe-self.adapter.ts";

/*
 * Integration test for `pipe-self.adapter.ts`: the compiled launcher names itself by the file it is, its links
 * followed. A path that has gone, as a deleted binary's, must answer as it stands rather than fail here, where
 * the command is only being named. The facts under test are the compiled macOS shape: no Linux launcher pid and
 * no entry script, which is the one branch that resolves the path through the file system.
 */

const scratchDirs: string[] = [];

afterAll(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

function scratchDirOf(): string {
  const root = `/tmp/seatd-pipe-self-test-${crypto.randomUUID()}`;
  scratchDirs.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

test("names the compiled launcher by the file it is, its links followed", () => {
  const dir = scratchDirOf();
  const realPath = `${dir}/seatd-pipe`;
  writeFileSync(realPath, "binary");
  const linkPath = `${dir}/seatd-pipe-link`;
  symlinkSync(realPath, linkPath);
  expect(selfCommandOf({ execPath: linkPath })).toEqual({ path: realpathSync(realPath), leadingArgs: [] });
});

test("names a launcher whose path has gone by the path as it stands", () => {
  const dir = scratchDirOf();
  const gonePath = `${dir}/gone/seatd-pipe`;
  expect(selfCommandOf({ execPath: gonePath })).toEqual({ path: gonePath, leadingArgs: [] });
});

test("routes a multi-call seatd binary via leading pipe subcommand unless dereferenced as seatd-pipe", () => {
  const dir = scratchDirOf();
  const multicall = `${dir}/seatd`;
  writeFileSync(multicall, "binary");
  const appletLink = `${dir}/seatd-pipe`;
  symlinkSync("seatd", appletLink);
  expect(selfCommandOf({ execPath: appletLink, isMulticall: true })).toEqual({
    path: realpathSync(multicall),
    leadingArgs: ["pipe"],
  });
  expect(selfCommandOf({ execPath: appletLink, linuxLauncherPid: 4200, isMulticall: true })).toEqual({
    path: "/proc/4200/exe",
    leadingArgs: ["pipe"],
  });
  const standaloneDir = scratchDirOf();
  const dereferenced = `${standaloneDir}/seatd-pipe`;
  writeFileSync(dereferenced, "binary");
  expect(selfCommandOf({ execPath: dereferenced, isMulticall: true })).toEqual({
    path: realpathSync(dereferenced),
    leadingArgs: [],
  });
});

test("names /proc/<pid>/exe on Linux even when execPath carries the deleted suffix", () => {
  const deleted = "/opt/seatd/seatd-pipe (deleted)";
  expect(selfCommandOf({ execPath: deleted, linuxLauncherPid: 4200 })).toEqual({
    path: "/proc/4200/exe",
    leadingArgs: [],
  });
  expect(selfCommandOf({ execPath: deleted, linuxLauncherPid: 4200, isMulticall: true })).toEqual({
    path: "/proc/4200/exe",
    leadingArgs: ["pipe"],
  });
});

test("strips the Linux deleted suffix when naming the surviving on-disk command after rename-over", () => {
  const fullDir = scratchDirOf();
  const fullSeatd = `${fullDir}/seatd`;
  writeFileSync(fullSeatd, "new-binary");
  expect(selfCommandOf({ execPath: `${fullSeatd} (deleted)`, isMulticall: true })).toEqual({
    path: realpathSync(fullSeatd),
    leadingArgs: ["pipe"],
  });

  const slimDir = scratchDirOf();
  const slimPipe = `${slimDir}/seatd-pipe`;
  writeFileSync(slimPipe, "new-binary");
  expect(selfCommandOf({ execPath: `${slimPipe} (deleted)`, isMulticall: true })).toEqual({
    path: realpathSync(slimPipe),
    leadingArgs: [],
  });

  const symlinkDir = scratchDirOf();
  const targetSeatd = `${symlinkDir}/seatd`;
  writeFileSync(targetSeatd, "new-binary");
  symlinkSync("seatd", `${symlinkDir}/seatd-pipe`);
  expect(selfCommandOf({ execPath: `${symlinkDir}/seatd-pipe (deleted)`, isMulticall: true })).toEqual({
    path: realpathSync(targetSeatd),
    leadingArgs: ["pipe"],
  });
});
