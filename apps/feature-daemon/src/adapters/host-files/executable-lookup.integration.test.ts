import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { createExecutableLookup } from "./executable-lookup.adapter.ts";

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path is not absolute: ${raw}`);
  }
  return parsed.value;
}

/** Tests in this file run concurrently, so each works in a folder of its own and removes it. */
function withTempDirectory(run: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "seatd-executable-lookup-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const lookup = createExecutableLookup();
const DATA_MODE = 0o644;
const EXECUTABLE_MODE = 0o755;

/** Classification follows the target, including when it changes after the link was made. */
function facts(path: AbsolutePath): {
  isFile: boolean;
  isDirectory: boolean;
  isExecutable: boolean | undefined;
  real: string | undefined;
} {
  return {
    isFile: lookup.isRegularFile(path),
    isDirectory: lookup.isDirectory(path),
    isExecutable: lookup.isExecutableFile?.(path),
    real: lookup.realPathOf(path),
  };
}

const missing = { isFile: false, isDirectory: false, isExecutable: false, real: undefined } as const;

describe("executable lookup", () => {
  test("a path and its chain of aliases track creation, chmod, and replacement by a directory", () => {
    withTempDirectory((directory) => {
      const target = absolute(join(directory, "tool"));
      const link = absolute(join(directory, "alias"));
      const outer = absolute(join(directory, "outer"));
      symlinkSync(target, link);
      symlinkSync(link, outer);
      expect(facts(target)).toEqual(missing);
      expect(facts(link)).toEqual(missing);

      writeFileSync(target, "#!/bin/sh\n");
      chmodSync(target, DATA_MODE);
      const real = realpathSync(target);
      expect(facts(target)).toEqual({ isFile: true, isDirectory: false, isExecutable: false, real });
      expect(facts(link)).toEqual(facts(target));
      expect(facts(absolute(join(target, "inside")))).toEqual(missing);

      chmodSync(target, EXECUTABLE_MODE);
      expect(facts(target).isExecutable).toBe(true);
      expect(facts(link)).toEqual(facts(target));
      expect(facts(outer)).toEqual(facts(target));

      rmSync(target);
      mkdirSync(target);
      expect(facts(target)).toEqual({ isFile: false, isDirectory: true, isExecutable: false, real });
      expect(facts(link)).toEqual(facts(target));
      expect(facts(outer)).toEqual(facts(target));
    });
  });

  test("a device is not a regular executable", () => {
    expect(facts(absolute("/dev/null"))).toMatchObject({
      isFile: false,
      isDirectory: false,
      isExecutable: false,
    });
  });

  test("a symlink loop has neither a usable target nor a real path", () => {
    withTempDirectory((directory) => {
      const first = absolute(join(directory, "first"));
      const second = absolute(join(directory, "second"));
      symlinkSync(second, first);
      symlinkSync(first, second);
      expect(facts(first)).toEqual(missing);
    });
  });
});
