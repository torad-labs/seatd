import { expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { committedFile, exportOf, type Outcome, redactedAs } from "./_export-oss-rig.ts";

/**
 * What a fifth adversarial reading found the export still got wrong: a rule and a name that spell the same text in
 * different Unicode forms, NFC and NFD, did not match, so a marker was missed and an excluded folder shipped. Each runs
 * the real export over a small git tree (_export-oss-rig.ts).
 */

/** One export holds every case, so it is given the time of several tests. */
const MANY_CASES_TESTS = 4;
const MANY_CASES_TIMEOUT_MS: number = TEST_TIMEOUT_MS * MANY_CASES_TESTS;
setDefaultTimeout(MANY_CASES_TIMEOUT_MS);

/** How many words at random the test adds to the one word of each letter. */
const RANDOM_WORDS = 8;
const SHORTEST_WORD = 3;
const LONGEST_WORD = 7;
/**
 * Letters a word is made of: plain ones, and ones whose NFC and NFD differ, an accented letter composed of a base and
 * a combining mark, one with two marks, a capital, and Hangul syllables, which NFD writes as their jamo.
 */
const LETTERS: readonly string[] = ["a", "r", "n", "o", "é", "ñ", "Å", "ö", "ç", "ệ", "Ǻ", "ü", "한", "글"];
const FORMS = ["NFC", "NFD"] as const;
/** One letter for each word, so no two markers or folders share a name. */
const FIRST_TAG: number = "a".codePointAt(0) ?? 0;

/** A word of LETTERS whose NFC and NFD differ, so its two forms are two byte strings. */
const WORD = fc
  .array(fc.constantFrom(...LETTERS), { minLength: SHORTEST_WORD, maxLength: LONGEST_WORD })
  .map((letters) => letters.join(""))
  .filter((word) => word.normalize("NFC") !== word.normalize("NFD"));

/** The words the test tries: each letter that has two forms alone, as the end of a word, and some words at random. */
function words(): string[] {
  const single = LETTERS.filter((letter) => letter.normalize("NFC") !== letter.normalize("NFD"));
  return [...single.map((letter) => `ab${letter}`), ...fc.sample(WORD, RANDOM_WORDS)];
}

/** What one word is tried as: a rule's and a name's form, and the marker and folder it makes, each its own. */
interface Side {
  readonly marker: string;
  readonly folder: string;
  readonly ruleForm: (typeof FORMS)[number];
  readonly nameForm: (typeof FORMS)[number];
  readonly label: string;
}

/** Each word under every pair of forms for a rule and a name; a letter in front of the word makes each its own. */
function sides(): Side[] {
  return words().flatMap((word, at) =>
    FORMS.flatMap((ruleForm) =>
      FORMS.map((nameForm) => {
        const tag =
          `${String.fromCodePoint(FIRST_TAG + at)}${ruleForm.slice(-1)}${nameForm.slice(-1)}`.toLowerCase();
        return {
          marker: `m${tag}${word}`,
          folder: `f${tag}${word}`,
          ruleForm,
          nameForm,
          label: `${word} with a ${ruleForm} rule and a ${nameForm} name`,
        };
      }),
    ),
  );
}

test("matches a marker and leaves out an excluded folder whichever form, NFC or NFD, each side writes", async () => {
  const cases = sides();
  const markers = cases.flatMap(({ marker, folder, ruleForm }) => [
    `exclude ${folder.normalize(ruleForm)}/`,
    `person ${marker.normalize(ruleForm)}`,
  ]);
  const tracked = new Map([
    ["keep.txt", "kept\n"],
    ...cases.flatMap(({ marker, folder, nameForm }, at): [string, string][] => [
      [`${folder.normalize(nameForm)}/private.md`, "a note\n"],
      [`notes/said-${at}.md`, `by ${marker.normalize(nameForm)}\n`],
      [`notes/${marker.normalize(nameForm)}.md`, "plain\n"],
    ]),
  ]);
  const result: Outcome = await exportOf(tracked, {
    args: ["--markers", ".docs/forms.txt"],
    async prepare(tree: string): Promise<void> {
      await Bun.write(`${tree}/.docs/forms.txt`, `${markers.join("\n")}\n`);
    },
  });
  for (const [at, { marker, folder, label }] of cases.entries()) {
    const excludedFolder = folder.normalize("NFC");
    expect(
      result.files.filter((file) => file.normalize("NFC").startsWith(`${excludedFolder}/`)),
      label,
    ).toEqual([]);
    // The said text and the marker-named file are each a person hit; the latter's path is redacted. A file system
    // may keep a name in either form, so the path is the one the copy holds, the name by its canonical form.
    const named = result.files.find(
      (file) => file.normalize("NFC") === `notes/${marker}.md`.normalize("NFC"),
    );
    expect(named, label).toBeDefined();
    expect(result.hits, label).toContain(`person\tnotes/said-${at}.md`);
    expect(result.hits, label).toContain(`person\t${redactedAs("person", named ?? "")}`);
  }
  expect(result.files).toContain("keep.txt");
  expect(result.hits.filter((hit) => hit.startsWith("person\t"))).toHaveLength(cases.length * 2);
});

test("matches a marker in a compatibility form, fullwidth or a ligature, and excludes by the canonical form alone", async () => {
  // NFKC reads ｚｅｐｈｙｒｉｎｅ as zephyrine and ﬁ as fi, for markers. An exclusion reads NFC alone, so neither the
  // ligature ﬁles/ excludes files/, nor data/ the fullwidth ｄａｔａ/: no public file is left out by a lookalike.
  const markers = ["exclude ﬁles/", "exclude data/", "person zephyrine", "tool glimmerfix"].join("\n");
  const result: Outcome = await exportOf(new Map([["keep.txt", "kept\n"]]), {
    args: ["--markers", ".docs/compatible.txt"],
    async prepare(tree: string): Promise<void> {
      await Bun.write(`${tree}/.docs/compatible.txt`, `${markers}\n`);
      await committedFile(tree, { path: "notes/wide.md", bytes: "by ｚｅｐｈｙｒｉｎｅ\n" });
      await committedFile(tree, { path: "notes/ligature.md", bytes: "the glimmerﬁx tool\n" });
      await committedFile(tree, { path: "files/public.md", bytes: "public\n" });
      await committedFile(tree, { path: "ｄａｔａ/public.md", bytes: "public\n" });
    },
  });
  expect(result.hits).toEqual(["person\tnotes/wide.md", "tool\tnotes/ligature.md"]);
  expect(result.files.filter((file) => file.endsWith("/public.md")).sort()).toEqual([
    "files/public.md",
    "ｄａｔａ/public.md",
  ]);
});
