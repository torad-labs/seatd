import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { ProofFinding } from "@seatd/protocol/root-folder";
import { absolute } from "#kernel/_seat-names.ts";
import { ensureRootFolder, findLegacyProof, prepareRootFolder } from "./root-folder.adapter.ts";

const OWNER_ONLY_DIRECTORY_MODE = 0o700;
const READABLE_DIRECTORY_MODE = 0o755;
const NO_ACCESS_MODE = 0o000;
/** A mode keeps its permission bits in its low nine bits, and its file type above them. */
const PERMISSION_BITS_MODULUS = 0o1000;

function modeOf(path: string): number {
  return statSync(path).mode % PERMISSION_BITS_MODULUS;
}

function reasonOf(finding: ProofFinding): string {
  if (finding.kind === "unreadable") {
    return finding.reason;
  }
  return "";
}

interface UnsearchableExpectation {
  readonly kind: ProofFinding["kind"];
  readonly reasonPart: string;
}

/** Root searches any folder, so the refusal shows only to an ordinary user. */
function unsearchableExpectation(isRoot: boolean): UnsearchableExpectation {
  if (isRoot) {
    return { kind: "file", reasonPart: "" };
  }
  return { kind: "unreadable", reasonPart: "EACCES" };
}

describe("the daemon root folder", () => {
  test("each prepare enforces owner-only permissions even after the directory has been widened", () => {
    const base = mkdtempSync("/tmp/seatd-root-folder-");
    try {
      const root = absolute(`${base}/nested/root`);
      prepareRootFolder(root);
      expect(statSync(root).isDirectory()).toBe(true);
      expect(modeOf(root)).toBe(OWNER_ONLY_DIRECTORY_MODE);
      prepareRootFolder(root);
      expect(modeOf(root)).toBe(OWNER_ONLY_DIRECTORY_MODE);

      chmodSync(root, READABLE_DIRECTORY_MODE);
      ensureRootFolder(root);
      expect(modeOf(root)).toBe(READABLE_DIRECTORY_MODE);
      const alias = absolute(`${base}/alias`);
      symlinkSync(root, alias);
      expect(() => prepareRootFolder(alias)).toThrow("not a symlink");
      expect(modeOf(root)).toBe(READABLE_DIRECTORY_MODE);
      prepareRootFolder(root);
      expect(modeOf(root)).toBe(OWNER_ONLY_DIRECTORY_MODE);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("the legacy root's host token, looked at", () => {
  test("a token and its alias prove the root only while the path resolves to a regular file", () => {
    const base = mkdtempSync("/tmp/seatd-root-proof-");
    const root = `${base}/.torad`;
    const token = `${root}/host.token`;
    const link = `${base}/linked.token`;
    try {
      expect(findLegacyProof(token)).toEqual({ kind: "none" });
      symlinkSync(token, link);
      expect(findLegacyProof(link)).toEqual({ kind: "none" });
      mkdirSync(root);
      writeFileSync(token, "");
      expect(findLegacyProof(token)).toEqual({ kind: "file" });
      expect(findLegacyProof(link)).toEqual({ kind: "file" });
      expect(findLegacyProof(`${token}/host.token`)).toEqual({ kind: "none" });
      chmodSync(root, NO_ACCESS_MODE);
      try {
        const finding = findLegacyProof(token);
        const expected = unsearchableExpectation(process.getuid?.() === 0);
        expect(finding.kind).toBe(expected.kind);
        expect(reasonOf(finding)).toContain(expected.reasonPart);
      } finally {
        chmodSync(root, OWNER_ONLY_DIRECTORY_MODE);
      }
      rmSync(token);
      mkdirSync(token);
      expect(findLegacyProof(token)).toEqual({ kind: "none" });
      expect(findLegacyProof(link)).toEqual({ kind: "none" });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
