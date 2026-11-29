import { expect, setDefaultTimeout, test } from "bun:test";
import { testsOn } from "../../packages/host/src/_platform-tests.ts";
import { setUp, setUpGit } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { awsKey } from "./_export-oss-key.ts";
import {
  committedFile,
  committedLink,
  exportOf,
  isWithoutGitleaks,
  LONE_80,
  LONE_81,
  type Outcome,
  redactedAs,
} from "./_export-oss-rig.ts";

/**
 * What a third adversarial reading found the export still got wrong: a file named for a credential printed when a
 * second finding named it, an accented name read apart from the same accented text in the markers file, and a link
 * judged by its target's text where the filesystem follows a folder link first. Each runs the real export over a
 * small git tree (_export-oss-rig.ts).
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

/** An accented marker, and an accented private folder, as a name in the tree and as text in the markers file. */
const ACCENTED_PERSON = "zéphyrine";
const ACCENTED_FOLDER = "privé";

const LETTER_K = 0x6b;

/** Commits every new file in `tree` by git's own NUL listing, so no name is read as text on the way in. */
async function committedByBytes(tree: string): Promise<void> {
  const add = "git add -f --pathspec-from-file=- --pathspec-file-nul";
  const listing = "git ls-files -z --others --exclude-standard -- . ':!untracked.txt' ':!.programs'";
  await setUp(["sh", "-c", `${listing} | ${add}`], { cwd: tree });
  await setUpGit(tree, "commit", "--quiet", "-m", "byte names");
}

test("redacts a file named for a credential in every line that names it, a second finding's among them", async () => {
  const key = awsKey();
  // The file is named for a key and holds a home path, so a second finding, of another class, names its path.
  const path = `fixtures/${key}.txt`;
  const result: Outcome = await exportOf(new Map([[path, `/home/${["some", "one-else"].join("")}\n`]]));
  const redacted = redactedAs("credential", path);
  // With the stand-in gitleaks, which finds nothing, the path holds no marker and is printed as it is.
  const withGitleaks = [`gitleaks:aws-access-token\t${redacted}`, `home-path\t${redacted}`];
  const withStandIn = [`home-path\t${path}`];
  expect(result.hits).toEqual([withGitleaks, withStandIn][Number(isWithoutGitleaks)] ?? withGitleaks);
  expect(result.printed.includes(key.slice("AKIA".length))).toBe(isWithoutGitleaks);
});

test("finds an accented marker in an accented name and its text, and leaves out an accented private folder", async () => {
  const markers = [`exclude ${ACCENTED_FOLDER}/`, `person ${ACCENTED_PERSON}`].join("\n");
  const result: Outcome = await exportOf(new Map([["keep.txt", "kept\n"]]), {
    args: ["--markers", ".docs/accented.txt"],
    async prepare(tree: string): Promise<void> {
      await Bun.write(`${tree}/.docs/accented.txt`, `${markers}\n`);
      await committedFile(tree, { path: `${ACCENTED_FOLDER}/note.md`, bytes: "a private note\n" });
      await committedFile(tree, { path: `notes/${ACCENTED_PERSON}.md`, bytes: "plain\n" });
      await committedFile(tree, { path: "notes/said.md", bytes: `by ${ACCENTED_PERSON}\n` });
    },
  });
  expect(result.files.filter((file) => file.startsWith(ACCENTED_FOLDER))).toEqual([]);
  expect(result.hits).toEqual(
    [`person\t${redactedAs("person", `notes/${ACCENTED_PERSON}.md`)}`, "person\tnotes/said.md"].sort(),
  );
  expect(result.printed).not.toContain(ACCENTED_PERSON);
});

test("follows a folder link before the .. after it, as the filesystem does, so a link out of the copy is found", async () => {
  // sub/link is a folder link to deep/inner, and sub/up -> link/.. is deep on disk, since link is followed first, but
  // sub read as text. x -> sub/up/../.. is then deep/../.. on disk, one above the copy's top, and the top read as text.
  const result: Outcome = await exportOf(
    new Map([
      ["deep/inner/keep.txt", "kept\n"],
      ["keep.txt", "kept\n"],
    ]),
    {
      async prepare(tree: string): Promise<void> {
        await committedLink(tree, { path: "sub/link", target: "../deep/inner" });
        await committedLink(tree, { path: "sub/up", target: "link/.." });
        await committedLink(tree, { path: "x", target: "sub/up/../.." });
        // y -> sub/up/inner/keep.txt is deep/inner/keep.txt on disk, which the copy holds; as text it is sub/inner/...
        await committedLink(tree, { path: "y", target: "sub/up/inner/keep.txt" });
      },
    },
  );
  expect(result.hits).toEqual(["symlink\tx"]);
});

test("follows a target's `.` and trailing slash only through a folder, as the filesystem does", async () => {
  // keep.txt/. and keep.txt/ name the folder a file is not, so on disk they reach nothing; sub/. is the folder sub.
  const result: Outcome = await exportOf(
    new Map([
      ["keep.txt", "kept\n"],
      ["sub/inner.txt", "kept\n"],
    ]),
    {
      async prepare(tree: string): Promise<void> {
        await committedLink(tree, { path: "dot", target: "keep.txt/." });
        await committedLink(tree, { path: "slash", target: "keep.txt/" });
        await committedLink(tree, { path: "folder", target: "sub/." });
      },
    },
  );
  expect(result.hits).toEqual(["symlink\tdot", "symlink\tslash"]);
});

// The two names a byte apart are not UTF-8, which macOS's APFS refuses, so this runs where such names can be made and
// registers nothing elsewhere, never a skip.
testsOn("linux", () => {
  test("redacts every path in the report when a credential's file cannot be told", async () => {
    // gitleaks names a file by its name read as UTF-8, and two names a byte apart that is not UTF-8 read alike; a key
    // in one of them names neither, so the report redacts every path, the other finding's too.
    const key = awsKey();
    const result: Outcome = await exportOf(
      new Map([["docs/note.md", `/home/${["some", "one-else"].join("")}\n`]]),
      {
        async prepare(tree: string): Promise<void> {
          const root = new TextEncoder().encode(`${tree}/`);
          await Bun.write(Uint8Array.from([...root, LETTER_K, LONE_80]), `AWS_ACCESS_KEY_ID=${key}\n`);
          await Bun.write(Uint8Array.from([...root, LETTER_K, LONE_81]), "plain\n");
          await committedByBytes(tree);
        },
      },
    );
    const paths = result.hits.map((hit) => hit.split("\t")[1] ?? "");
    // With the stand-in gitleaks, which finds nothing, no credential is unattributed and the note's path is printed.
    // Every path but the unattributed finding's own place-holder is redacted, the note's among them.
    const named = paths.filter((path) => path !== "<unattributed>");
    const isRedacted = named.length > 0 && named.every((path) => path.startsWith("<redacted:"));
    expect({ isRedacted, hasNote: result.hits.includes("home-path\tdocs/note.md") }).toEqual({
      isRedacted: !isWithoutGitleaks,
      hasNote: isWithoutGitleaks,
    });
  });
});
