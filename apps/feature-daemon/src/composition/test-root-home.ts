import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";

/**
 * The home a test root gives its seats and its transcript lookup when a test names none: a path beside the root's
 * own folder that nothing creates, so every delivery is unverifiable there. It is the scene's own, never a path every
 * machine shares. Measured on macOS, where `/home` belongs to the automounter: the seatd CLI takes 9 to 19 s to run
 * even `--version` with `HOME` under `/home`, and under 1 s with `HOME` anywhere else, while `bun -e 1` is fast under
 * both. A stack sample of the slow run shows Bun's file threads blocked in `mkdirat` and `openat`; which path under
 * `HOME` they were making was not seen.
 */
export function testHomeOf(rootDir: AbsolutePath): AbsolutePath {
  // The root is an absolute path, so this is one; only parsing gives the type, and the refusal cannot happen.
  const parsed = parseAbsolutePath(`${rootDir}-home`);
  if (!parsed.ok) {
    throw new Error(`${rootDir}-home is not an absolute path`);
  }
  return parsed.value;
}
