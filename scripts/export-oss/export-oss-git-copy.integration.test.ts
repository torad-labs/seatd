import { expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";
import { testsOn } from "../../packages/host/src/_platform-tests.ts";
import { runToEnd, setUp, setUpGit } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  BYTE_ORDER_MARK,
  committedLink,
  EXPORT,
  environmentIn,
  exportOf,
  FAILED,
  LONE_80,
  LONE_81,
  MARKERS,
  NEUTRAL,
  type Outcome,
  withRepository,
} from "./_export-oss-rig.ts";

/**
 * Links that leave the copy or loop, private files under other names, names kept byte for byte, and isolation from the
 * repository's own git store. Each runs the real export over a small git tree (_export-oss-rig.ts);
 * export-oss-redaction.integration.test.ts holds what its report and errors print.
 */

const PROPERTY_TESTS = 4;
const PROPERTY_TIMEOUT_MS: number = TEST_TIMEOUT_MS * PROPERTY_TESTS;
setDefaultTimeout(PROPERTY_TIMEOUT_MS);

const NAME_RUNS = 6;
/** More folder links than any filesystem follows in one path, so a target through them is a loop. */
const LOOP_DEPTH = 60;
const SLASH = 0x2f;
const LETTER_K = 0x6b;
const LETTER_A = 0x41;
const LINE_FEED = 0x0a;
/** `./` as hex, which every name `find .` prints begins with, and a name whose next byte is ASCII. */
const DOT_SLASH = "2e2f";
const ASCII_START = /^2e2f[0-7]/u;
const SPACES = /\s+/gu;

test("reports a link out of the copy from its top, and links that loop", async () => {
  const result: Outcome = await exportOf(new Map([["keep.txt", "kept\n"]]), {
    async prepare(tree: string): Promise<void> {
      await committedLink(tree, { path: "escape", target: "../README.md" });
      await committedLink(tree, { path: "one", target: "two" });
      await committedLink(tree, { path: "two", target: "one" });
      await committedLink(tree, { path: "fine", target: "keep.txt" });
      await committedLink(tree, { path: "hop", target: "fine" });
      // A folder link that loops, followed for the target that runs through it: loop/loop/... never ends.
      await committedLink(tree, { path: "loop", target: "." });
      await committedLink(tree, { path: "deep", target: `${"loop/".repeat(LOOP_DEPTH)}keep.txt` });
    },
  });
  expect(result.hits).toEqual(["symlink\tdeep", "symlink\tescape", "symlink\tone", "symlink\ttwo"]);
});

test("leaves out .docs given as a link at the top, the markers file read through it", async () => {
  // .docs is a link to the real folder, and only the link is tracked; the markers are read through it.
  const linked: Outcome = await exportOf(new Map([["keep.txt", "kept\n"]]), {
    args: ["--markers", "docs-real/oss-export-markers.txt"],
    async prepare(tree: string): Promise<void> {
      await setUp(["git", "rm", "-q", "--cached", "-r", ".docs"], { cwd: tree });
      await setUp(["mv", ".docs", "docs-real"], { cwd: tree });
      await committedLink(tree, { path: ".docs", target: "docs-real" });
    },
  });
  expect(linked.files.filter((file) => file === ".docs" || file.startsWith(".docs/"))).toEqual([]);
});

test("refuses a tree where a public file has the markers file's content, a copy of it or a hard link", async () => {
  const copy: Outcome = await exportOf(new Map([["public/rules.txt", MARKERS]]));
  const linked: Outcome = await exportOf(new Map(), {
    async prepare(tree: string): Promise<void> {
      await setUp(["ln", ".docs/oss-export-markers.txt", "hard-rules.txt"], { cwd: tree });
      await setUpGit(tree, "add", "--", "hard-rules.txt");
      await setUpGit(tree, "commit", "--quiet", "-m", "a hard link");
    },
  });
  for (const outcome of [copy, linked]) {
    expect({ exit: outcome.exit, says: outcome.printed.includes("markers file's content") }).toEqual({
      exit: FAILED,
      says: true,
    });
  }
});

test("leaves out a private path given as a link, a folder's name with no trailing slash", async () => {
  const result: Outcome = await exportOf(
    new Map([
      ["real/note.md", "a record\n"],
      ["keep.txt", "kept\n"],
    ]),
    {
      async prepare(tree: string): Promise<void> {
        await committedLink(tree, { path: "private-records", target: "real" });
      },
    },
  );
  expect(result.files.filter((file) => file.startsWith("private-records"))).toEqual([]);
});

/** The names a byte-name case commits beside the README: two a UTF-8 read makes one, and a BOM-led one. */
function byteNames(tail: readonly number[]): Uint8Array[] {
  return [
    Uint8Array.from(tail),
    Uint8Array.from([LONE_81, ...tail.slice(1)]),
    Uint8Array.from([...BYTE_ORDER_MARK, LETTER_A]),
  ];
}

/** Commits each of `names`, and `ignored` past the tree's ignore rule, by git's own NUL listing, never as text. */
async function committedByteNames(
  tree: string,
  { names, ignored }: { names: readonly Uint8Array[]; ignored: Uint8Array },
): Promise<void> {
  const root = new TextEncoder().encode(`${tree}/`);
  for (const name of [...names, ignored]) {
    await Bun.write(Uint8Array.from([...root, ...name]), "kept\n");
  }
  const add = "git add -f --pathspec-from-file=- --pathspec-file-nul";
  await setUp(
    ["sh", "-c", `git ls-files -z --others --exclude-standard -- . ':!untracked.txt' ':!.programs' | ${add}`],
    {
      cwd: tree,
    },
  );
  await setUp(["sh", "-c", `git ls-files -z --others --ignored --exclude-standard -- 'ign-*' | ${add}`], {
    cwd: tree,
  });
  await setUpGit(tree, "commit", "--quiet", "-m", "byte names");
}

/** The names of the files at the top of `folder` with a byte past ASCII, as hex, read so no byte is lost. */
async function highByteNames(folder: string): Promise<string[]> {
  const listed = await runToEnd(["sh", "-c", "find . -maxdepth 1 -type f -print0 | od -An -v -tx1"], {
    cwd: folder,
  });
  return listed.stdout
    .replaceAll(SPACES, " ")
    .trim()
    .split(" 00")
    .map((name) => name.trim().replaceAll(" ", ""))
    .filter((name) => name.startsWith(DOT_SLASH) && !ASCII_START.test(name))
    .sort((one, other) => one.localeCompare(other));
}

// A Linux filesystem holds any byte in a name; macOS's APFS holds UTF-8 alone and refuses 0x80, so these two run where
// such a name can be made, and register nothing elsewhere, never a skip.
testsOn("linux", () => {
  test("an ignored name keeps a public one out of the ignored list when the two differ only in a byte UTF-8 drops", async () => {
    // 0x80 and 0x81 are each U+FFFD to a UTF-8 decoder, so a list read as UTF-8 takes the public name for the ignored.
    await withRepository(
      new Map([
        ["README.md", "# thing\n"],
        [".docs/oss-export-markers.txt", "exclude private-records/\n"],
      ]),
      async (tree) => {
        const root = new TextEncoder().encode(`${tree}/`);
        await Bun.write(
          Uint8Array.from([...root, ...new TextEncoder().encode(".gitignore")]),
          Uint8Array.from([LETTER_K, LONE_81, LINE_FEED]),
        );
        await Bun.write(Uint8Array.from([...root, LETTER_K, LONE_80]), "public\n");
        await Bun.write(Uint8Array.from([...root, LETTER_K, LONE_81]), "local\n");
        await setUp(
          [
            "sh",
            "-c",
            "printf 'k\\200\\0k\\201\\0.gitignore\\0' | git add -f --pathspec-from-file=- --pathspec-file-nul",
          ],
          { cwd: tree },
        );
        await setUpGit(tree, "commit", "--quiet", "-m", "two names a byte apart");
        await runToEnd(["bash", EXPORT, `${tree}/out`], { cwd: tree, env: environmentIn(tree) });
        const listed = await runToEnd(["sh", "-c", "ls -A | od -An -v -tx1"], { cwd: `${tree}/out` });
        const hex = listed.stdout.replaceAll(/\s+/gu, "");
        expect({ hasPublic: hex.includes("6b80"), hasIgnored: hex.includes("6b81") }).toEqual({
          hasPublic: true,
          hasIgnored: false,
        });
      },
    );
  });
});

testsOn("linux", () => {
  test("keeps every name byte for byte, high bytes and a byte order mark among them", async () => {
    // Names of bytes no UTF-8 decoder keeps apart: 0x80 and 0x81 both read as U+FFFD, and a BOM is dropped at a start.
    const tails = fc
      .uint8Array({ minLength: 1, maxLength: 3 })
      .map((tail) => [LONE_80, ...tail].filter((byte) => byte !== SLASH && byte !== 0));
    const tracked = new Map([
      ["README.md", "# thing\n"],
      [".docs/oss-export-markers.txt", "exclude private-records/\n"],
      [".gitignore", "ign-*\n"],
    ]);
    await fc.assert(
      fc.asyncProperty(tails, async (tail) => {
        await withRepository(tracked, async (tree) => {
          const names = byteNames(tail);
          await committedByteNames(tree, {
            names,
            ignored: Uint8Array.from([...new TextEncoder().encode("ign-"), ...BYTE_ORDER_MARK]),
          });
          const run = await runToEnd(["bash", EXPORT, `${tree}/out`], {
            cwd: tree,
            env: environmentIn(tree),
          });
          // Each distinct name stays its own file, and the ignored one is gone.
          const expected = names
            .map((name) => `${DOT_SLASH}${name.toHex()}`)
            .sort((one, other) => one.localeCompare(other));
          expect({ exit: run.exit, found: await highByteNames(`${tree}/out`) }, run.stdout).toEqual({
            exit: 0,
            found: expected,
          });
        });
      }),
      { numRuns: NAME_RUNS },
    );
  });
});

test("creates, removes and changes no file in the repository's own git store", async () => {
  await withRepository(NEUTRAL, async (tree) => {
    await setUpGit(tree, "config", "core.splitIndex", "true");
    await setUpGit(tree, "update-index", "--split-index");
    await Bun.write(`${tree}/README.md`, "# changed, not staged\n");
    // Each file of .git but its loose objects, by its content: git refreshes the mtime of a shared index or a loose
    // object it reads, which is no write, and nothing else may change.
    const contents = [
      "find",
      ".git",
      "-type",
      "f",
      "-not",
      "-path",
      ".git/objects/*",
      "-exec",
      "shasum",
      "{}",
      "+",
    ];
    const before = await runToEnd(contents, { cwd: tree });
    const run = await runToEnd(["bash", EXPORT, `${tree}/out`], { cwd: tree, env: environmentIn(tree) });
    const after = await runToEnd(contents, { cwd: tree });
    const sorted = (listed: string): string[] => listed.split("\n").sort();
    expect({ exit: run.exit, files: sorted(after.stdout) }, run.stderr).toEqual({
      exit: 0,
      files: sorted(before.stdout),
    });
  });
});
