import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { findUserRuntimeDir } from "./user-runtime-dir.adapter.ts";

/** This process's user, whose folders the tests make. */
const uid = process.getuid?.() ?? -1;

test("the runtime path must be a directory owned by the uid it names", () => {
  const parent = mkdtempSync("/tmp/seatd-user-runtime-");
  const path = `${parent}/${uid}`;
  try {
    expect(findUserRuntimeDir(uid, parent)).toBeUndefined();
    writeFileSync(path, "");
    expect(findUserRuntimeDir(uid, parent)).toBeUndefined();
    rmSync(path);
    mkdirSync(path);
    mkdirSync(`${parent}/${uid + 1}`);
    expect(findUserRuntimeDir(uid, parent)).toBe(path);
    expect(findUserRuntimeDir(uid + 1, parent)).toBeUndefined();
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
