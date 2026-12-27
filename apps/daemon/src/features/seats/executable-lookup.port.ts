import type { AbsolutePath } from "#kernel/absolute-path.ts";

/**
 * What the provider trust rules need to know about files (`server/Dispatch.kt:148-280`). Paths are
 * judged as written: the legacy's trust rules are lexical and resolve no symlink
 * (`server/Dispatch.kt:213-235`), and a `stat` that follows links is all they ask of a file. The one
 * exception is the file an agent resolves to, which is read through its links so a login shell under
 * another name is never admitted as an agent (docs/harness-profiles.md section 3.1).
 */
export interface ExecutableLookup {
  isRegularFile(path: AbsolutePath): boolean;
  isExecutableFile?(path: AbsolutePath): boolean;
  isDirectory(path: AbsolutePath): boolean;
  /** The path with every symlink in it followed; undefined when it cannot be followed to something. */
  realPathOf(path: AbsolutePath): AbsolutePath | undefined;
}
