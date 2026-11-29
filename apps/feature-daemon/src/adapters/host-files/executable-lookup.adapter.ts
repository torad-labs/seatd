import { accessSync, constants, realpathSync, statSync } from "node:fs";
import type { ExecutableLookup } from "#features/seats/executable-lookup.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";

/** `statSync` follows symlinks, as the legacy does. Anything it cannot read is not a match (`server/Dispatch.kt:151,246`). */
function statOf(path: AbsolutePath): ReturnType<typeof statSync> {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function realPathOf(path: AbsolutePath): AbsolutePath | undefined {
  try {
    const parsed = parseAbsolutePath(realpathSync(path));
    if (!parsed.ok) {
      return undefined;
    }
    return parsed.value;
  } catch {
    return undefined;
  }
}

/**
 * The real `ExecutableLookup`, over `node:fs` `statSync` and `realpathSync`, which the Bun-native
 * policy allows (11-bun-native-policy.md). `stat` follows symlinks, and paths are judged as written:
 * nothing is resolved to a real path for the legacy's trust rules, as they resolve none
 * (`server/Dispatch.kt:213-235`). The real path is asked for only to tell what file an agent would
 * run. Every question is answered with a value. A path that is missing, unreadable, or part of a
 * symlink loop answers `false`, or no real path.
 */
export function createExecutableLookup(): ExecutableLookup {
  return {
    isRegularFile: (path: AbsolutePath): boolean => statOf(path)?.isFile() ?? false,
    isExecutableFile: (path: AbsolutePath): boolean => {
      if (!statOf(path)?.isFile()) {
        return false;
      }
      try {
        accessSync(path, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    isDirectory: (path: AbsolutePath): boolean => statOf(path)?.isDirectory() ?? false,
    realPathOf,
  };
}
