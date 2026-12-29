import { expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";
import { setUp } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  committedFile,
  committedLink,
  exportOf,
  FAILED,
  FOUND,
  MARKERS,
  type Outcome,
  PERSON,
  redactedAs,
} from "./_export-oss-rig.ts";

/**
 * What the copy holds and what its report prints, as an adversarial reading of the export found them missed: each the
 * case that showed it, or a property over generated names where one case stands for many. Each runs the real export
 * over a small git tree (_export-oss-rig.ts). PERSON is the marker throughout, and no report may print it.
 * export-oss-decoding.integration.test.ts holds the encodings.
 */

/** A property runs the export once a case, so it is given the time of several tests. */
const PROPERTY_TESTS = 4;
const PROPERTY_TIMEOUT_MS: number = TEST_TIMEOUT_MS * PROPERTY_TESTS;
setDefaultTimeout(PROPERTY_TIMEOUT_MS);

/** How many generated names a property tries: each is a whole export. */
const NAME_RUNS = 6;
/** A name's last part that holds a line feed, a tab, a quote, a backslash or a space, as git allows. */
const AWKWARD_TAIL = /^[a-z]{1,6}[\n\t"\\ ]?[a-z]{0,4}\n?$/u;

test("reads no file through a folder swapped for a link out of the tree after it was staged", async () => {
  const outside = `/tmp/export-oss-outside-${crypto.randomUUID()}`;
  try {
    const result: Outcome = await exportOf(new Map([["d/f.txt", "inside\n"]]), {
      async prepare(tree: string): Promise<void> {
        await Bun.write(`${outside}/f.txt`, `OUTSIDE ${PERSON}\n`);
        await setUp(["rm", "-rf", "d"], { cwd: tree });
        await setUp(["ln", "-s", outside, "d"], { cwd: tree });
      },
    });
    // git reads the staged file as gone from the working tree, so the copy holds neither it nor what the link reaches.
    expect({ exit: result.exit, hits: result.hits }, result.printed).toEqual({ exit: 0, hits: [] });
    expect(result.files.filter((file) => file.startsWith("d/"))).toEqual([]);
  } finally {
    await setUp(["rm", "-rf", outside], { cwd: "/" });
  }
});

test("distinguishes markers in file, folder and link names from markers and escapes in link targets", async () => {
  const result: Outcome = await exportOf(
    new Map([
      [`docs/${PERSON}.txt`, "plain\n"],
      ["keep.txt", "kept\n"],
    ]),
    {
      async prepare(tree: string): Promise<void> {
        await committedLink(tree, { path: "escape", target: ".." });
        await committedLink(tree, { path: "docs/up", target: "../.." });
        await committedLink(tree, { path: "docs/fine", target: "../keep.txt" });
        await committedLink(tree, { path: "docs/named", target: `${PERSON}/../../keep.txt` });
        await committedLink(tree, { path: `docs/${PERSON}.link`, target: "../keep.txt" });
        // Keep docs/${PERSON} absent: the marked target above cannot traverse a missing folder.
        await committedLink(tree, { path: `notes/${PERSON}/pin`, target: "../../keep.txt" });
      },
    },
  );
  expect(result.exit).toBe(FOUND);
  // A file, a link, and the folder the second link is in: three paths, each printed as its own hash.
  const paths = [`notes/${PERSON}`, `docs/${PERSON}.link`, `docs/${PERSON}.txt`];
  expect(result.hits).toEqual([
    ...paths.map((path) => `person\t${redactedAs("person", path)}`).sort((a, b) => a.localeCompare(b)),
    "person\tdocs/named",
    "symlink\tdocs/named",
    "symlink\tdocs/up",
    "symlink\tescape",
  ]);
  expect(result.printed).not.toContain(PERSON);
});

test("refuses a markers file with no exclude line, and one in the tree outside .docs/", async () => {
  const noExclude = MARKERS.split("\n")
    .filter((line) => !line.startsWith("exclude "))
    .join("\n");
  const missing: Outcome = await exportOf(new Map([[".docs/no-exclude.txt", noExclude]]), {
    args: ["--markers", ".docs/no-exclude.txt"],
  });
  expect({
    exit: missing.exit,
    files: missing.files,
    saysWhy: missing.printed.includes("no exclude line"),
  }).toEqual({
    exit: FAILED,
    files: [],
    saysWhy: true,
  });
  const outside: Outcome = await exportOf(new Map([["private/rules.txt", MARKERS]]), {
    args: ["--markers", "private/rules.txt"],
  });
  expect({ exit: outside.exit, saysWhy: outside.printed.includes("outside .docs/") }).toEqual({
    exit: FAILED,
    saysWhy: true,
  });
});

test("leaves out an excluded folder however its path is spelled, and refuses one that names the whole tree", async () => {
  const markers = ["exclude ./private-records/", "exclude notes//./inner"].join("\n");
  const result: Outcome = await exportOf(
    new Map([
      [".docs/spelled.txt", markers],
      ["private-records/note.md", "a record\n"],
      ["notes/inner/note.md", "a record\n"],
      ["notes/kept.md", "kept\n"],
    ]),
    { args: ["--markers", ".docs/spelled.txt"] },
  );
  expect(result.files, result.printed).toContain("notes/kept.md");
  expect(result.files.filter((file) => file.endsWith("note.md"))).toEqual([]);
  const whole: Outcome = await exportOf(new Map([[".docs/whole.txt", "exclude ./\n"]]), {
    args: ["--markers", ".docs/whole.txt"],
  });
  expect({ exit: whole.exit, files: whole.files }).toEqual({ exit: FAILED, files: [] });
});

test("leaves out the markers file by its real path when it is named through a link", async () => {
  const tracked = new Map([
    [".docs/rules.txt", MARKERS],
    ["private-records/note.md", "a record\n"],
    ["keep.txt", "kept\n"],
  ]);
  const result: Outcome = await exportOf(tracked, {
    args: ["--markers", "private/read-rules.txt"],
    async prepare(tree: string): Promise<void> {
      await committedLink(tree, { path: "private/read-rules.txt", target: "../.docs/rules.txt" });
    },
  });
  expect(result.files).not.toContain("private-records/note.md");
  expect(result.files).toContain("keep.txt");
  expect(result.files.filter((file) => file.includes("rules"))).toEqual(["private/read-rules.txt"]);
  // The link stays, and reaches nothing the copy holds, which is a hit to look at.
  expect(result.hits).toContain("symlink\tprivate/read-rules.txt");
});

test("an ignored tracked file stays out and an unrelated one stays in, whatever their names hold", async () => {
  await fc.assert(
    fc.asyncProperty(fc.stringMatching(AWKWARD_TAIL), async (tail) => {
      const tracked = new Map([
        [".gitignore", "local-*\n"],
        ["public.txt", "public\n"],
      ]);
      const result: Outcome = await exportOf(tracked, {
        async prepare(tree: string): Promise<void> {
          await committedFile(tree, { path: `local-${tail}`, bytes: "local\n" });
          await committedFile(tree, { path: "local-prefix\npublic.txt", bytes: "local\n" });
        },
      });
      expect(result.files).toContain("public.txt");
      expect(result.files.filter((file) => file.startsWith("local-"))).toEqual([]);
    }),
    { numRuns: NAME_RUNS },
  );
});

test("names a path with control characters quoted, so no line feed breaks a record", async () => {
  // A file that is binary is a hit for its content alone, so the path is quoted, not redacted.
  const result: Outcome = await exportOf(new Map(), {
    async prepare(tree: string): Promise<void> {
      await committedFile(tree, { path: "docs/line\nfeed.txt", bytes: Uint8Array.from([0]) });
    },
  });
  // git quotes the line feed as the two characters a backslash and an n, inside double quotes.
  const quoted = `"${["docs/line", "feed.txt"].join(String.raw`\n`)}"`;
  expect(result.hits).toEqual([`binary\t${quoted}`]);
});

test("passes the vendored author's exact attribution and no other author line", async () => {
  const toml = "packages/screen-engine/native/vendor/rio-vt/Cargo.toml";
  // Both addresses are joined here, so this file holds neither as a mailbox the export's own sweep would find.
  const upstream: Outcome = await exportOf(
    new Map([[toml, `authors = ["Raphael Amorim <${["rapha850", "gmail.com"].join("@")}>"]\n`]]),
  );
  const other: Outcome = await exportOf(
    new Map([[toml, `authors = ["Someone <${["someone", "quarry-mail.net"].join("@")}>"]\n`]]),
  );
  expect({ upstream: upstream.hits, other: other.hits }).toEqual({
    upstream: [],
    other: [`mailbox\t${toml}`],
  });
});
