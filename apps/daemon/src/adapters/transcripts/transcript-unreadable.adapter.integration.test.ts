import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { seatNamed } from "#kernel/_seat-names.ts";
import {
  adapterFor,
  assistantLine,
  locatedPath,
  sizeOf,
  userLine,
  writeTranscript,
} from "./_transcript-adapter-fixtures.ts";
import { withHome } from "./_transcript-locator-fixtures.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";

/** A byte range's end that is nowhere near a transcript that is not there. */
const ANY_RANGE_END_BYTES = 100;
const NO_ACCESS_MODE = 0o000;
const OWNER_WRITES_MODE = 0o644;
const OWNER_SEARCHES_MODE = 0o755;
// Permissions do not stop root, so these run only where they can show anything.
const isRoot = process.getuid?.() === 0;

describe("transcript adapter on a file not written yet", () => {
  test("a missing transcript cannot be counted and has no size until its empty file appears", () => {
    withHome((homeDir) => {
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir: "/home/m/x",
        harnessSessionId: "missing",
      }));
      const path = locatedPath(adapter, "builder-a");
      expect(adapter.size(path)).toBeUndefined();
      expect(() =>
        adapter.countMatches(path, {
          fromByte: 0,
          toByte: ANY_RANGE_END_BYTES,
          normalized: adapter.normalize("hello world"),
        }),
      ).toThrow();
      expect(adapter.readLatestAssistantText(path)).toBeUndefined();

      writeTranscript(path, []);
      expect(adapter.size(path)).toBe(0);
      expect(adapter.readLatestAssistantText(path)).toBeUndefined();
    });
  });
});

describe.skipIf(isRoot)("transcript adapter on a transcript that cannot be read", () => {
  test("a transcript that is there but cannot be read throws, and is never counted as 0 matches", () => {
    withHome((homeDir) => {
      const stamped = "host: are you there";
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir: "/home/m/x",
        harnessSessionId: "locked",
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [userLine(stamped), assistantLine("yes")]);
      const bytes = readFileSync(path).length;
      const normalized = normalizeTranscriptText(stamped);
      expect(adapter.countMatches(path, { fromByte: 0, toByte: bytes, normalized })).toBe(1);

      chmodSync(path, NO_ACCESS_MODE);
      try {
        expect(adapter.size(path)).toBe(bytes);
        expect(() => adapter.countMatches(path, { fromByte: 0, toByte: bytes, normalized })).toThrow();
        expect(() => adapter.countMatches(path, { fromByte: 1, toByte: bytes, normalized })).toThrow();
        expect(adapter.readLatestAssistantText(path)).toBeUndefined();
      } finally {
        chmodSync(path, OWNER_WRITES_MODE);
      }
      expect(adapter.countMatches(path, { fromByte: 0, toByte: bytes, normalized })).toBe(1);

      const folder = path.slice(0, path.lastIndexOf("/"));

      chmodSync(folder, NO_ACCESS_MODE);
      try {
        expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(path);
        expect(() => adapter.size(path)).toThrow();
      } finally {
        chmodSync(folder, OWNER_SEARCHES_MODE);
      }
      expect(adapter.size(path)).toBe(readFileSync(path).length);
    });
  });
});

describe("transcript adapter on a last line the harness has not finished", () => {
  test("malformed records and a truncated last line do not hide valid turns", () => {
    withHome((homeDir) => {
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir: "/home/m/x",
        harnessSessionId: "sess-trunc",
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [
        userLine("first"),
        "this is not json",
        "{ broken json with first",
        assistantLine("answer one"),
      ]);
      const sizeBefore = sizeOf(adapter, path);
      expect(
        adapter.countMatches(path, {
          fromByte: 0,
          toByte: sizeBefore,
          normalized: adapter.normalize("first"),
        }),
      ).toBe(1);
      expect(adapter.readLatestAssistantText(path)).toBe("answer one");

      // Append a truncated JSON line (no newline, partial)
      const truncated = `{"type":"user","message":{"role":"user","content":"truncated`;
      writeFileSync(path, readFileSync(path, "utf8") + truncated);

      // The truncated line must not crash and must not count as a user turn.
      const sizeAfter = sizeOf(adapter, path);
      expect(
        adapter.countMatches(path, {
          fromByte: 0,
          toByte: sizeAfter,
          normalized: adapter.normalize("truncated"),
        }),
      ).toBe(0);
      // Latest assistant should still be the previous complete one.
      expect(adapter.readLatestAssistantText(path)).toBe("answer one");

      // Now complete the truncated line properly and add a new assistant turn
      writeFileSync(
        path,
        `${readFileSync(path, "utf8").replace(truncated, `${JSON.stringify(userLine("second"))}\n`)}${JSON.stringify(assistantLine("answer two"))}\n`,
      );
      expect(
        adapter.countMatches(path, {
          fromByte: 0,
          toByte: sizeOf(adapter, path),
          normalized: adapter.normalize("second"),
        }),
      ).toBe(1);
      expect(adapter.readLatestAssistantText(path)).toBe("answer two");
    });
  });
});
