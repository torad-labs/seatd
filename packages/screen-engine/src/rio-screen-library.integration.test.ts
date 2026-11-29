// Integration test: how the screen engine finds and opens its native library. Build the library first
// with build-native. Each lookup runs in a folder of its own under /tmp.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "./_screen-test-support.ts";
import { findScreenLibrary, RioScreen } from "./rio-screen.ts";
import type { ScreenLibraryLookup } from "./rio-screen.types.ts";
import { DEFAULT_LIBRARY_PATH, LIBRARY_FILE_NAME } from "./rio-screen-library.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/** Where each place of the lookup is, in a folder of its own. Nothing is written until a test copies a library in. */
interface Layout {
  readonly folder: string;
  readonly configured: string;
  /** The executable of a compiled install, and the library that sits beside it. */
  readonly executable: string;
  readonly beside: string;
  readonly sourceTree: string;
}

/** `text` as a regular expression that matches it and nothing else. */
const literally = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * dlopen's reason when the file at `path` is not there: glibc's "<path>: cannot open shared object file: No such file
 * or directory" on Linux, dyld's "'<path>' (no such file)" on macOS. dyld also tries each path under its system
 * volumes and says "(no such file)" of those, which says nothing of `path` itself.
 */
const missingAt = (path: string): RegExp =>
  new RegExp(
    `${literally(path)}: cannot open shared object file: No such file|'${literally(path)}' \\(no such file\\)`,
    "u",
  );

const folders: string[] = [];

afterAll(async () => {
  await Promise.all(folders.map((folder) => Bun.spawn(["rm", "-rf", folder]).exited));
});

const lay = (): Layout => {
  const folder = `/tmp/seatd-screen-library-${crypto.randomUUID()}`;
  folders.push(folder);
  return {
    folder,
    configured: `${folder}/chosen/engine.so`,
    executable: `${folder}/bin/seatd-daemon`,
    beside: `${folder}/bin/${LIBRARY_FILE_NAME}`,
    sourceTree: `${folder}/tree/${LIBRARY_FILE_NAME}`,
  };
};

/** A copy of the real library, so which copy the lookup opened shows in the path it answers. */
const copyLibraryTo = async (path: string): Promise<void> => {
  await Bun.write(path, Bun.file(DEFAULT_LIBRARY_PATH));
};

const compiled = (places: Layout): ScreenLibraryLookup => ({
  configuredPath: undefined,
  home: { kind: "compiled", executablePath: places.executable },
});

const fromSource = (places: Layout): ScreenLibraryLookup => ({
  configuredPath: undefined,
  home: { kind: "source", libraryPath: places.sourceTree },
});

const failureOf = (lookup: ScreenLibraryLookup): Error => {
  try {
    findScreenLibrary(lookup);
  } catch (caught) {
    if (caught instanceof Error) {
      return caught;
    }
    throw new Error(`the lookup threw something that is not an Error: ${String(caught)}`, { cause: caught });
  }
  throw new Error(`the lookup found a library, and it should not have: ${JSON.stringify(lookup)}`);
};

/** The error a screen raises when it is opened on this library path. */
const openingFailureOf = (libraryPath: string): Error => {
  try {
    using _screen = new RioScreen({ cols: 80, rows: 24, libraryPath });
  } catch (caught) {
    if (caught instanceof Error) {
      return caught;
    }
    throw new Error(`opening the library threw something that is not an Error: ${String(caught)}`, {
      cause: caught,
    });
  }
  throw new Error(`the library at ${libraryPath} was opened, and it should not have been`);
};

const causeMessageOf = (error: Error): string => {
  const { cause } = error;
  if (cause instanceof Error) {
    return cause.message;
  }
  throw new Error(`the error carries no cause: ${error.message}`);
};

describe("opening the screen engine library", () => {
  test("a missing library names the path and dlopen's reason, and keeps the cause", () => {
    const missing = Bun.fileURLToPath(
      new URL("../native/target/release/no-such-library.so", import.meta.url),
    );
    const error = openingFailureOf(missing);
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.message).toContain(missing);
    expect(error.message).toContain(causeMessageOf(error));
    expect(error.message).toMatch(missingAt(missing));
  });

  test("a file that is present but no library is reported as a load failure, not as missing", () => {
    const packageManifest = Bun.fileURLToPath(new URL("../package.json", import.meta.url));
    const error = openingFailureOf(packageManifest);
    expect(error.message).toContain(`library at ${packageManifest} could not be loaded`);
    expect(error.message).toContain(causeMessageOf(error));
    expect(error.message).not.toMatch(missingAt(packageManifest));
  });
});

describe("looking for the screen engine library by a configured path", () => {
  test("a configured path is the only place looked, in a compiled install and in source execution", async () => {
    const places = lay();
    await Promise.all([places.configured, places.beside, places.sourceTree].map(copyLibraryTo));

    expect(findScreenLibrary({ ...compiled(places), configuredPath: places.configured })).toBe(
      places.configured,
    );
    expect(findScreenLibrary({ ...fromSource(places), configuredPath: places.configured })).toBe(
      places.configured,
    );
  });

  test("a mistyped configured path is an error, never answered by another library", async () => {
    const places = lay();
    await Promise.all([places.beside, places.sourceTree].map(copyLibraryTo));

    for (const home of [compiled(places).home, fromSource(places).home]) {
      const error = failureOf({ configuredPath: places.configured, home });
      expect(error.message).toContain(places.configured);
      expect(error.message).toMatch(missingAt(places.configured));
      expect(error.message).toContain("The only place looked: the configured path");
      expect(error.message).not.toContain(places.beside);
      expect(error.message).not.toContain(places.sourceTree);
    }
  });

  test("an empty configured path is a configured path, not an absent one, even after a lookup without it succeeded", async () => {
    const places = lay();
    await copyLibraryTo(places.sourceTree);
    expect(findScreenLibrary(fromSource(places))).toBe(places.sourceTree);

    const error = failureOf({ ...fromSource(places), configuredPath: "" });

    expect(error.message).toContain("The only place looked: the configured path");
  });
});

describe("looking for the screen engine library in a compiled install", () => {
  test("a compiled install opens the library beside its executable", async () => {
    const places = lay();
    await copyLibraryTo(places.beside);

    expect(findScreenLibrary(compiled(places))).toBe(places.beside);
  });

  test("a compiled install with no library beside it fails naming that place and no other", () => {
    const places = lay();

    const error = failureOf(compiled(places));

    expect(error.message).toContain(places.beside);
    expect(error.message).toContain(`beside the running executable ${places.executable}`);
    expect(error.message).toMatch(missingAt(places.beside));
    expect(error.message).not.toContain("$bunfs");
    expect(error.cause).toBeInstanceOf(Error);
  });

  test("a library beside a compiled executable that is no library is a load failure, not a missing file", async () => {
    const places = lay();
    await Bun.write(places.beside, "not a shared object\n");

    const error = failureOf(compiled(places));

    expect(error.message).toContain(`library at ${places.beside} could not be loaded`);
    expect(error.message).not.toMatch(missingAt(places.beside));
  });
});

describe("looking for the screen engine library in source execution", () => {
  test("source execution opens the source tree's library", async () => {
    const places = lay();
    await copyLibraryTo(places.sourceTree);

    expect(findScreenLibrary(fromSource(places))).toBe(places.sourceTree);
  });

  test("source execution with no library in the source tree fails naming that place and no other", () => {
    const places = lay();

    const error = failureOf(fromSource(places));

    expect(error.message).toContain(places.sourceTree);
    expect(error.message).toContain("The only place looked: in the source tree's build output");
    expect(error.message).toMatch(missingAt(places.sourceTree));
  });
});

describe("looking for the screen engine library from a process that runs for real", () => {
  // The two kinds of process, run for real. A process that runs from source is Bun, so the library a
  // seatd checkout built is the one it must open, whatever sits beside the Bun binary.
  test("a process run from source opens the source tree's library, not one beside the Bun binary", async () => {
    const places = lay();
    const bun = `${places.folder}/runtime/bun`;
    // A file of the library's name beside the Bun binary that no loader can open: a process that looked there would
    // fail to open its screen, so the screen that opens is the source tree's.
    await Bun.write(`${places.folder}/runtime/${LIBRARY_FILE_NAME}`, "not a library\n");
    await Bun.spawn(["cp", process.execPath, bun]).exited;
    const program = `${places.folder}/open-screen.ts`;
    const engine = JSON.stringify(Bun.fileURLToPath(new URL("rio-screen.ts", import.meta.url)));
    const library = JSON.stringify(Bun.fileURLToPath(new URL("rio-screen-library.ts", import.meta.url)));
    await Bun.write(
      program,
      [
        `import { findScreenLibrary as find, RioScreen } from ${engine};`,
        `import { screenLibraryLookupOf as lookupOf } from ${library};`,
        "using _screen = new RioScreen({ cols: 20, rows: 2 });",
        "const opened = find(lookupOf(undefined));",
        "console.log(JSON.stringify(opened));",
        "",
      ].join("\n"),
    );

    const child = Bun.spawn([bun, program], {
      env: Object.fromEntries([["HOME", places.folder]]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toBe(DEFAULT_LIBRARY_PATH);
  });
});
