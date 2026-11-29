import { promises } from "node:fs";

/*
 * The real path of a file, every symlink resolved. Bun has no `realpath` of its own (11-bun-native-policy.md); the
 * bridge needs it to keep an import a project's memory file makes inside the session's folder, whatever links lead
 * out of it.
 */

/** The path with every symlink resolved; `undefined` when it does not exist or cannot be resolved. */
async function realPathOf(path: string): Promise<string | undefined> {
  try {
    return await promises.realpath(path);
  } catch {
    return undefined;
  }
}

export { realPathOf };
