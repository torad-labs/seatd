// Where the native library is looked for: one place, by what the process runs from, and the failure
// that names it when it does not open. Opening it, and the C symbols it must hold, are in rio-screen-ffi.ts.
import { suffix } from "bun:ffi";
import type { ScreenLibraryHome, ScreenLibraryLookup } from "./rio-screen.types.ts";

const folderOf = (path: string): string => {
  const cut = path.lastIndexOf("/");
  if (cut > 0) {
    return path.slice(0, cut);
  }
  return "/";
};

/** Bun's folder inside a compiled executable, where this module's own path is when the daemon was compiled. */
const COMPILED_ROOT = "/$bunfs/";

/** What this process runs from. Source execution has no business beside the Bun binary, so it never looks there. */
const runningHome = (): ScreenLibraryHome => {
  if (DEFAULT_LIBRARY_PATH.startsWith(COMPILED_ROOT)) {
    return { kind: "compiled", executablePath: process.execPath };
  }
  return { kind: "source", libraryPath: DEFAULT_LIBRARY_PATH };
};

export interface LibraryPlace {
  readonly path: string;
  readonly description: string;
}

/**
 * The library's file name, in cargo's output folder and beside the executables of scripts/build.ts. Its extension is
 * the platform's, as cargo writes it: `so` on Linux, `dylib` on macOS.
 */
export const LIBRARY_FILE_NAME: string = `libseatd_screen.${suffix}`;

/** Where scripts/build-native.ts leaves the library, in the source tree. */
export const DEFAULT_LIBRARY_PATH: string = Bun.fileURLToPath(
  new URL(`../native/target/release/${LIBRARY_FILE_NAME}`, import.meta.url),
);

/** The one place to look. A configured path wins over where the process runs from. */
export const placeOf = (lookup: ScreenLibraryLookup): LibraryPlace => {
  if (lookup.configuredPath !== undefined) {
    return { path: lookup.configuredPath, description: "the configured path" };
  }
  if (lookup.home.kind === "compiled") {
    const { executablePath } = lookup.home;
    return {
      path: `${folderOf(executablePath)}/${LIBRARY_FILE_NAME}`,
      description: `beside the running executable ${executablePath}`,
    };
  }
  return { path: lookup.home.libraryPath, description: "in the source tree's build output" };
};

/**
 * The failure when the place did not open. dlopen's own reason stays in the message, because the
 * fixes differ: a missing file says "No such file or directory", a file that is no library says so
 * in its own words, and a stale build that lacks a symbol names the symbol. Each is cured by a
 * build, so the message ends with the command. It names the place and says it was the only one.
 */
export const loadFailure = (place: LibraryPlace, cause: unknown): Error => {
  let detail = String(cause);
  if (cause instanceof Error) {
    detail = cause.message;
  }
  const advice = `Build it with bun run build-native. An installed daemon needs ${LIBRARY_FILE_NAME} in its own folder, where bun run build puts it`;
  const reason = `the screen engine library at ${place.path} could not be loaded: ${detail}. The only place looked: ${place.description}. ${advice}`;
  return new Error(reason, { cause });
};

/**
 * The lookup this process makes: the configured path, if any, and where the process runs from. A
 * caller that must know the library opens before it builds anything else, as the daemon does at
 * start, passes this to `findScreenLibrary`, and a screen later opens the same place.
 */
export const screenLibraryLookupOf = (configuredPath: string | undefined): ScreenLibraryLookup => ({
  configuredPath,
  home: runningHome(),
});
