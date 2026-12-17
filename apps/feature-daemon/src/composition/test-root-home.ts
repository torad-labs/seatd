import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";

/**
 * The home a test root gives its seats and its transcript lookup when a test names none: a path beside the root's
 * own folder that nothing creates, so every delivery is unverifiable there. It is the scene's own, never a path
 * every machine shares: on macOS `/home` is the automounter's, and a program started with a `HOME` under it (the
 * CLI a test runs is one, and Bun itself stalls) waits seconds for each run.
 */
export function testHomeOf(rootDir: AbsolutePath): AbsolutePath {
  const parsed = parseAbsolutePath(`${rootDir}-home`);
  if (!parsed.ok) {
    throw new Error(`${rootDir}-home is not an absolute path`);
  }
  return parsed.value;
}
