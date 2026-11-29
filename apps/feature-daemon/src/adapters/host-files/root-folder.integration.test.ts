import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { ProofFinding } from "@seatd/protocol/root-folder";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { findLegacyProof, prepareRootFolder } from "./root-folder.adapter.ts";

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path refused: ${raw}`);
  }
  return parsed.value;
}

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
  test("is created owner-only, and preparing it again keeps it so", () => {
    const base = mkdtempSync("/tmp/seatd-root-folder-");
    try {
      const root = absolute(`${base}/nested/root`);
      prepareRootFolder(root);
      expect(statSync(root).isDirectory()).toBe(true);
      expect(modeOf(root)).toBe(OWNER_ONLY_DIRECTORY_MODE);
      prepareRootFolder(root);
      expect(modeOf(root)).toBe(OWNER_ONLY_DIRECTORY_MODE);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("an existing readable folder is tightened to owner-only", () => {
    const base = mkdtempSync("/tmp/seatd-root-folder-");
    try {
      const root = absolute(`${base}/root`);
      prepareRootFolder(root);
      chmodSync(root, READABLE_DIRECTORY_MODE);
      expect(modeOf(root)).toBe(READABLE_DIRECTORY_MODE);
      prepareRootFolder(root);
      expect(modeOf(root)).toBe(OWNER_ONLY_DIRECTORY_MODE);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("the legacy root's host token, looked at", () => {
  test("a regular file, or a link to one, proves the root", () => {
    const base = mkdtempSync("/tmp/seatd-root-proof-");
    try {
      mkdirSync(`${base}/.torad`);
      writeFileSync(`${base}/.torad/host.token`, "");
      expect(findLegacyProof(`${base}/.torad/host.token`)).toEqual({ kind: "file" });
      symlinkSync(`${base}/.torad/host.token`, `${base}/linked.token`);
      expect(findLegacyProof(`${base}/linked.token`)).toEqual({ kind: "file" });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("nothing there, a folder in its place, a path through a file, or a dangling link proves nothing", () => {
    const base = mkdtempSync("/tmp/seatd-root-proof-");
    try {
      expect(findLegacyProof(`${base}/.torad/host.token`)).toEqual({ kind: "none" });
      mkdirSync(`${base}/.torad/host.token`, { recursive: true });
      expect(findLegacyProof(`${base}/.torad/host.token`)).toEqual({ kind: "none" });
      writeFileSync(`${base}/plain`, "");
      expect(findLegacyProof(`${base}/plain/host.token`)).toEqual({ kind: "none" });
      symlinkSync(`${base}/gone`, `${base}/dangling.token`);
      expect(findLegacyProof(`${base}/dangling.token`)).toEqual({ kind: "none" });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a folder that cannot be searched leaves the question open, with the system's reason", () => {
    const base = mkdtempSync("/tmp/seatd-root-proof-");
    try {
      mkdirSync(`${base}/.torad`);
      writeFileSync(`${base}/.torad/host.token`, "");
      chmodSync(`${base}/.torad`, NO_ACCESS_MODE);
      const finding = findLegacyProof(`${base}/.torad/host.token`);
      const expected = unsearchableExpectation(process.getuid?.() === 0);
      expect(finding.kind).toBe(expected.kind);
      expect(reasonOf(finding)).toContain(expected.reasonPart);
    } finally {
      chmodSync(`${base}/.torad`, OWNER_ONLY_DIRECTORY_MODE);
      rmSync(base, { recursive: true, force: true });
    }
  });
});
