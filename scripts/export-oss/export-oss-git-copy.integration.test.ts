import { expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";
import { testsOn } from "../../packages/host/src/_platform-tests.ts";
import { runToEnd, setUp, setUpGit, withTree } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  BYTE_ORDER_MARK,
  committedLink,
  EXPORT,
  environmentIn,
  exists,
  exported,
  exportOf,
  FAILED,
  FOUND,
  LONE_80,
  LONE_81,
  listing,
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
/** `./` as hex, which every name `find .` prints begins with. */
const DOT_SLASH = "2e2f";
const SPACES = /\s+/gu;

test("reports a link out of the copy from its top, and links that loop", async () => {
  const result: Outcome = await exportOf(new Map([["keep.txt", "kept\n"]]), {
    async prepare(tree: string): Promise<void> {
      await committedLink(tree, { path: "escape", target: "../README.md" });
      await committedLink(tree, { path: "outside", target: "/etc/hosts" });
      await committedLink(tree, { path: "one", target: "two" });
      await committedLink(tree, { path: "two", target: "one" });
      await committedLink(tree, { path: "fine", target: "keep.txt" });
      await committedLink(tree, { path: "hop", target: "fine" });
      // A folder link that loops, followed for the target that runs through it: loop/loop/... never ends.
      await committedLink(tree, { path: "loop", target: "." });
      await committedLink(tree, { path: "deep", target: `${"loop/".repeat(LOOP_DEPTH)}keep.txt` });
    },
  });
  expect(result.exit, result.printed).toBe(FOUND);
  expect(result.hits).toEqual([
    "symlink\tdeep",
    "symlink\tescape",
    "symlink\tone",
    "symlink\toutside",
    "symlink\ttwo",
  ]);
});

test("excludes private folder links even in a successful copy with external markers", async () => {
  const tracked = new Map([...NEUTRAL, ["real/note.md", "a record\n"] as const]);
  await withRepository(tracked, async (tree) => {
    await setUp(["git", "rm", "-q", "--cached", "-r", ".docs"], { cwd: tree });
    await setUp(["mv", ".docs", "docs-real"], { cwd: tree });
    await committedLink(tree, { path: ".docs", target: "docs-real" });
    await committedLink(tree, { path: "private-records", target: "real" });

    // The real markers path is outside .docs, so an empty listing here alone proves no exclusion.
    const refused = await exported(tree, { args: ["--markers", "docs-real/oss-export-markers.txt"] });
    expect(refused.exit).toBe(FAILED);
    expect(refused.stderr).toContain("outside .docs/");
    expect(await exists(refused.folder)).toBe(false);
    await withTree({ "rules.txt": MARKERS }, async (external) => {
      const run = await exported(tree, { args: ["--markers", `${external}/rules.txt`] });
      expect(run.exit, run.stderr).toBe(0);
      const kept = await listing(run.folder);
      expect(kept).toContain("real/note.md");
      expect(kept.filter((file) => file === ".docs" || file.startsWith(".docs/"))).toEqual([]);
      expect(kept.filter((file) => file.startsWith("private-records"))).toEqual([]);
    });
  });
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

/** The names a byte-name case commits beside the README: two a UTF-8 read makes one, and a BOM-led one. */
function byteNames(tail: readonly number[]): Uint8Array[] {
  return [
    Uint8Array.from(tail),
    Uint8Array.from([LONE_81, ...tail.slice(1)]),
    Uint8Array.from([...BYTE_ORDER_MARK, LETTER_A]),
    Uint8Array.from([LETTER_K, LONE_80]),
  ];
}

/** Commits each of `names`, and `ignored` past the tree's ignore rule, by git's own NUL listing, never as text. */
async function committedByteNames(
  tree: string,
  { names, ignored }: { names: readonly Uint8Array[]; ignored: Uint8Array },
): Promise<void> {
  const root = new TextEncoder().encode(`${tree}/`);
  // k\\200 is public, k\\201 is ignored, even though both names decode to k followed by U+FFFD.
  await Bun.write(
    `${tree}/.gitignore`,
    Uint8Array.from([...new TextEncoder().encode("ign-*\n"), LETTER_K, LONE_81, LINE_FEED]),
  );
  await setUpGit(tree, "add", "--", ".gitignore");
  for (const name of [...names, ignored, Uint8Array.from([LETTER_K, LONE_81])]) {
    await Bun.write(Uint8Array.from([...root, ...name]), "kept\n");
  }
  const add = "git add -f --pathspec-from-file=- --pathspec-file-nul";
  await setUp(
    ["sh", "-c", `git ls-files -z --others --exclude-standard -- . ':!untracked.txt' ':!.programs' | ${add}`],
    {
      cwd: tree,
    },
  );
  await setUp(
    ["sh", "-c", `git ls-files -z --others --ignored --exclude-standard -- 'ign-*' 'k*' | ${add}`],
    {
      cwd: tree,
    },
  );
  await setUpGit(tree, "commit", "--quiet", "-m", "byte names");
}

/** All regular files at the top of the export as hex, including any ignored name that slipped through. */
async function fileNames(folder: string): Promise<string[]> {
  const listed = await runToEnd(["sh", "-c", "find . -maxdepth 1 -type f -print0 | od -An -v -tx1"], {
    cwd: folder,
  });
  return listed.stdout
    .replaceAll(SPACES, " ")
    .trim()
    .split(" 00")
    .map((name) => name.trim().replaceAll(" ", ""))
    .filter((name) => name.startsWith(DOT_SLASH))
    .sort((one, other) => one.localeCompare(other));
}

// APFS refuses the invalid UTF-8 names in this property.
testsOn("linux", () => {
  test("exports distinct raw names and BOMs byte-for-byte without confusing ignored and public names", async () => {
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
          const expected = [
            ...names,
            new TextEncoder().encode("README.md"),
            new TextEncoder().encode(".gitignore"),
          ]
            .map((name) => `${DOT_SLASH}${name.toHex()}`)
            .sort((one, other) => one.localeCompare(other));
          expect({ exit: run.exit, found: await fileNames(`${tree}/out`) }, run.stdout).toEqual({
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
