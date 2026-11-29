import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { findUserRuntimeDir } from "./user-runtime-dir.adapter.ts";

/** This process's user, whose folders the tests make. */
const uid = process.getuid?.() ?? -1;

/** Runs `look` over a fresh parent folder, which it removes afterwards. */
function withParent(look: (parent: string) => void): void {
  const parent = mkdtempSync("/tmp/seatd-user-runtime-");
  try {
    look(parent);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

describe("the user's runtime folder", () => {
  test("is found when it is a folder the user owns", () => {
    withParent((parent) => {
      mkdirSync(`${parent}/${uid}`);
      expect(findUserRuntimeDir(uid, parent)).toBe(`${parent}/${uid}`);
    });
  });

  test("is not found when it is missing or is a file", () => {
    withParent((parent) => {
      expect(findUserRuntimeDir(uid, parent)).toBeUndefined();
      writeFileSync(`${parent}/${uid}`, "");
      expect(findUserRuntimeDir(uid, parent)).toBeUndefined();
    });
  });

  test("is not found when another user owns it", () => {
    withParent((parent) => {
      // The folder is this user's, so for any other id it is someone else's.
      mkdirSync(`${parent}/${uid + 1}`);
      expect(findUserRuntimeDir(uid + 1, parent)).toBeUndefined();
    });
  });
});
