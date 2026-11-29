import { expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";
import { runToEnd, setUp } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  committedFile,
  committedLink,
  EXPORT,
  exists,
  exportOf,
  FAILED,
  FOUND,
  MARKERS,
  NEUTRAL,
  type Outcome,
  PERSON,
  redactedAs,
  withRepository,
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

test("reports a link whose target leaves the copy, a bare .. among them, and one naming a marker", async () => {
  const result: Outcome = await exportOf(new Map([["keep.txt", "kept\n"]]), {
    async prepare(tree: string): Promise<void> {
      await committedLink(tree, { path: "escape", target: ".." });
      await committedLink(tree, { path: "docs/up", target: "../.." });
      await committedLink(tree, { path: "docs/fine", target: "../keep.txt" });
      await committedLink(tree, { path: "docs/named", target: `${PERSON}/../../keep.txt` });
    },
  });
  // docs/named's target runs through a folder named for the marker that the copy does not hold, so on disk it reaches
  // nothing, as `..` after a missing name reaches nothing: a marker hit and a symlink hit.
  expect(result.hits).toEqual([
    "person\tdocs/named",
    "symlink\tdocs/named",
    "symlink\tdocs/up",
    "symlink\tescape",
  ]);
  expect(result.printed).not.toContain(PERSON);
});

test("sweeps every name in a path, a folder's and a link's, and prints each marked path as a class and a hash", async () => {
  const result: Outcome = await exportOf(
    new Map([
      [`docs/${PERSON}.txt`, "plain\n"],
      ["keep.txt", "kept\n"],
    ]),
    {
      async prepare(tree: string): Promise<void> {
        await committedLink(tree, { path: `docs/${PERSON}.link`, target: "../keep.txt" });
        await committedLink(tree, { path: `docs/${PERSON}/pin`, target: "../../keep.txt" });
      },
    },
  );
  expect(result.exit).toBe(FOUND);
  // A file, a link, and the folder the second link is in: three paths, each printed as its own hash.
  const paths = [`docs/${PERSON}`, `docs/${PERSON}.link`, `docs/${PERSON}.txt`];
  const expected = paths.map((path) => `person\t${redactedAs("person", path)}`);
  expect([...result.hits].sort()).toEqual(expected.sort((one, other) => one.localeCompare(other)));
  expect(result.printed).not.toContain(PERSON);
});

test("leaves out what the markers file's exclude lines name, a force-added file among them", async () => {
  const result: Outcome = await exportOf(
    new Map([
      ["private-records/note.md", "a record\n"],
      ["keep.txt", "kept\n"],
    ]),
  );
  expect(result.files).not.toContain("private-records/note.md");
  expect(result.files).toContain("keep.txt");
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

test("leaves out the markers file by its real path when it is named through a link", async () => {
  const result: Outcome = await exportOf(new Map([[".docs/rules.txt", MARKERS]]), {
    args: ["--markers", "private/read-rules.txt"],
    async prepare(tree: string): Promise<void> {
      await committedLink(tree, { path: "private/read-rules.txt", target: "../.docs/rules.txt" });
    },
  });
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

test("refuses a folder that holds only a file named by a line feed, and keeps that file", async () => {
  const result: Outcome = await exportOf(new Map(), {
    async prepare(tree: string): Promise<void> {
      await Bun.write(`${tree}/out/\n`, "kept\n");
    },
  });
  expect({ exit: result.exit, files: result.files }).toEqual({ exit: FAILED, files: ["\n"] });
});

test("exits 2 and makes no folder when its temporary folder cannot be made, and never prints the folder given", async () => {
  await withRepository(NEUTRAL, async (tree) => {
    const env = Object.fromEntries([...Object.entries(Bun.env), ["TMPDIR", `${tree}/no-such-folder`]]);
    const broken = await runToEnd(["bash", EXPORT, `${tree}/out`], { cwd: tree, env });
    expect({ exit: broken.exit, isMade: await exists(`${tree}/out`) }).toEqual({
      exit: FAILED,
      isMade: false,
    });
    const named = await runToEnd(["bash", EXPORT, `${tree}/${PERSON}-out`], { cwd: tree, env: Bun.env });
    expect(`${named.stdout}${named.stderr}`).not.toContain(PERSON);
  });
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

test("finds no home path inside a URL's path", async () => {
  const result: Outcome = await exportOf(
    new Map([["src/api.ts", 'const URL = "https://example.com/api/home/status";\n']]),
  );
  expect(result.hits).toEqual([]);
});
