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

describe("executable lookup, files and directories", () => {
  test("PATH lookup distinguishes runnable regular files, including through symlinks", () => {
    withTempDirectory((directory) => {
      const file = join(directory, "tool");
      const link = join(directory, "alias");
      writeFileSync(file, "#!/bin/sh\n");
      chmodSync(file, DATA_MODE);
      symlinkSync(file, link);
      expect(lookup.isExecutableFile?.(absolute(file))).toBe(false);
      expect(lookup.isExecutableFile?.(absolute(link))).toBe(false);
      chmodSync(file, EXECUTABLE_MODE);
      expect(lookup.isExecutableFile?.(absolute(file))).toBe(true);
      expect(lookup.isExecutableFile?.(absolute(link))).toBe(true);
      expect(lookup.isExecutableFile?.(absolute(directory))).toBe(false);
      expect(lookup.isExecutableFile?.(absolute(join(directory, "missing")))).toBe(false);
    });
  });

  test("a regular file is a file and not a directory", () => {
    withTempDirectory((directory) => {
      const file = join(directory, "claude");
      writeFileSync(file, "#!/bin/sh\n");
      expect(lookup.isRegularFile(absolute(file))).toBe(true);
      expect(lookup.isDirectory(absolute(file))).toBe(false);
    });
  });

  test("a directory is a directory and not a file", () => {
    withTempDirectory((directory) => {
      expect(lookup.isDirectory(absolute(directory))).toBe(true);
      expect(lookup.isRegularFile(absolute(directory))).toBe(false);
    });
  });

  test("a missing path is neither", () => {
    withTempDirectory((directory) => {
      const missing = absolute(join(directory, "absent"));
      expect(lookup.isRegularFile(missing)).toBe(false);
      expect(lookup.isDirectory(missing)).toBe(false);
    });
  });

  test("a device is not a regular file", () => {
    expect(lookup.isRegularFile(absolute("/dev/null"))).toBe(false);
  });

  test("a path through a file is neither a file nor a directory", () => {
    withTempDirectory((directory) => {
      const file = join(directory, "plain");
      writeFileSync(file, "x");
      const through = absolute(join(file, "inside"));
      expect(lookup.isRegularFile(through)).toBe(false);
      expect(lookup.isDirectory(through)).toBe(false);
    });
  });
});

describe("executable lookup, symlinks", () => {
  test("a symlink to a file counts as that file", () => {
    withTempDirectory((directory) => {
      const target = join(directory, "claude-2.1.0");
      const link = join(directory, "claude");
      writeFileSync(target, "#!/bin/sh\n");
      symlinkSync(target, link);
      expect(lookup.isRegularFile(absolute(link))).toBe(true);
    });
  });

  test("a symlink to a directory counts as that directory", () => {
    withTempDirectory((directory) => {
      const target = join(directory, "versions");
      const link = join(directory, "current");
      mkdirSync(target);
      symlinkSync(target, link);
      expect(lookup.isDirectory(absolute(link))).toBe(true);
    });
  });

  test("a dangling symlink is not a file", () => {
    withTempDirectory((directory) => {
      const link = join(directory, "dangling");
      symlinkSync(join(directory, "nowhere"), link);
      expect(lookup.isRegularFile(absolute(link))).toBe(false);
    });
  });
});

describe("executable lookup, real paths and loops", () => {
  test("a real path follows every link to the file at the end, and a plain file is its own", () => {
    withTempDirectory((directory) => {
      const shell = join(directory, "shells", "bash");
      mkdirSync(join(directory, "shells"));
      writeFileSync(shell, "#!/bin/sh\n");
      const middle = join(directory, "sh");
      const alias = join(directory, "Bash");
      symlinkSync(shell, middle);
      symlinkSync(middle, alias);
      const real = realpathSync(shell);
      expect<string | undefined>(lookup.realPathOf(absolute(alias))).toBe(real);
      expect<string | undefined>(lookup.realPathOf(absolute(shell))).toBe(real);
    });
  });

  test("a dangling symlink or a loop has no real path", () => {
    withTempDirectory((directory) => {
      const dangling = join(directory, "dangling");
      symlinkSync(join(directory, "nowhere"), dangling);
      const first = join(directory, "first");
      const second = join(directory, "second");
      symlinkSync(second, first);
      symlinkSync(first, second);
      expect(lookup.realPathOf(absolute(dangling))).toBeUndefined();
      expect(lookup.realPathOf(absolute(first))).toBeUndefined();
    });
  });

  test("a symlink loop answers without throwing", () => {
    withTempDirectory((directory) => {
      const first = join(directory, "first");
      const second = join(directory, "second");
      symlinkSync(second, first);
      symlinkSync(first, second);
      expect(lookup.isRegularFile(absolute(first))).toBe(false);
      expect(lookup.isDirectory(absolute(first))).toBe(false);
    });
  });
});
