import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import {
  adapterFor,
  assistantLine,
  locatedPath,
  seatNamed,
  sizeOf,
  userLine,
  withHome,
  writeTranscript,
} from "./_transcript-adapter-fixtures.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";

/** A byte range's end that is nowhere near a transcript that is not there. */
const ANY_RANGE_END_BYTES = 100;
const NO_ACCESS_MODE = 0o000;
const OWNER_WRITES_MODE = 0o644;
const OWNER_SEARCHES_MODE = 0o755;
// Permissions do not stop root, so these run only where they can show anything.
const isRoot = process.getuid?.() === 0;

describe("transcript adapter sizing a transcript", () => {
  test("size returns byte size and undefined for missing file", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-size";
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      expect(adapter.size(path)).toBeUndefined();

      writeTranscript(path, [userLine("hello"), assistantLine("world")]);
      const bytes = readFileSync(path).length;
      expect(adapter.size(path)).toBe(bytes);
    });
  });

  test("size returns 0 for empty file", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-empty";
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, []);
      expect(adapter.size(path)).toBe(0);
    });
  });
});

describe("transcript adapter on a file not written yet", () => {
  test("a file not written yet has no size, and counting it throws rather than answer 0", () => {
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
    });
  });
});

describe.skipIf(isRoot)("transcript adapter on a transcript in a folder that cannot be searched", () => {
  test("a transcript in a folder that cannot be searched cannot be sized, and is not reported absent", () => {
    withHome((homeDir) => {
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir: "/home/m/x",
        harnessSessionId: "hidden",
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [userLine("host: hello there")]);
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

describe("transcript adapter on lines that are not whole", () => {
  test("unparseable lines are skipped, never thrown", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-broken";
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [
        userLine("good message"),
        "this is not json",
        "{ broken json",
        assistantLine("ok"),
      ]);
      const size = sizeOf(adapter, path);
      expect(
        adapter.countMatches(path, {
          fromByte: 0,
          toByte: size,
          normalized: adapter.normalize("good message"),
        }),
      ).toBe(1);
      expect(adapter.readLatestAssistantText(path)).toBe("ok");
    });
  });
});

describe("transcript adapter on a last line the harness has not finished", () => {
  test("truncated last line is ignored", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-trunc";
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [userLine("first"), assistantLine("answer one")]);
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
