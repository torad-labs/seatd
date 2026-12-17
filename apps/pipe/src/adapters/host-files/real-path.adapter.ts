import { realpathSync } from "node:fs";

/*
 * The real path of a file, every symlink resolved. Bun has no `realpath` of its own (11-bun-native-policy.md); the
 * bridge needs it to keep an import a project's memory file makes inside the session's folder, whatever links lead
 * out of it. It is read through `realpathSync`, since `node:fs`'s `promises` also writes files and is not imported
 * outside the one whole-file write (`one-atomic-replace`).
 */

const UNRESOLVABLE_PATH_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "EACCES",
  "EPERM",
  "ENAMETOOLONG",
]);

function isUnresolvablePathError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    UNRESOLVABLE_PATH_CODES.has(error.code)
  );
}

/** The path with every symlink resolved; `undefined` when it does not exist or cannot be resolved. */
function realPathOf(path: string): Promise<string | undefined> {
  try {
    return Promise.resolve(realpathSync(path));
  } catch (error: unknown) {
    if (isUnresolvablePathError(error)) {
      return Promise.resolve(undefined);
    }
    return Promise.reject(error);
  }
}

export { realPathOf };
