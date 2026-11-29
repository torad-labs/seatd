import { expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { committedFile, exportOf, type Outcome } from "./_export-oss-rig.ts";

/**
 * What a fifth adversarial reading found the export still got wrong: a rule and a name that spell the same text in
 * different Unicode forms, NFC and NFD, did not match, so a marker was missed and an excluded folder shipped. Each runs
 * the real export over a small git tree (_export-oss-rig.ts).
 */

const PROPERTY_TESTS = 4;
const PROPERTY_TIMEOUT_MS: number = TEST_TIMEOUT_MS * PROPERTY_TESTS;
setDefaultTimeout(PROPERTY_TIMEOUT_MS);

/** How many words and forms the property tries: each is a whole export. */
const FORM_RUNS = 24;
const SHORTEST_WORD = 3;
const LONGEST_WORD = 7;
/**
 * Letters a word is made of: plain ones, and ones whose NFC and NFD differ, an accented letter composed of a base and
 * a combining mark, one with two marks, a capital, and Hangul syllables, which NFD writes as their jamo.
 */
const LETTERS: readonly string[] = ["a", "r", "n", "o", "é", "ñ", "Å", "ö", "ç", "ệ", "Ǻ", "ü", "한", "글"];
const FORMS = ["NFC", "NFD"] as const;

/** A word of LETTERS whose NFC and NFD differ, so its two forms are two byte strings. */
const WORD = fc
  .array(fc.constantFrom(...LETTERS), { minLength: SHORTEST_WORD, maxLength: LONGEST_WORD })
  .map((letters) => letters.join(""))
  .filter((word) => word.normalize("NFC") !== word.normalize("NFD"));

test("matches a marker and leaves out an excluded folder whichever form, NFC or NFD, each side writes", async () => {
  const sides = fc.record({
    marker: WORD,
    folder: WORD,
    ruleForm: fc.constantFrom(...FORMS),
    nameForm: fc.constantFrom(...FORMS),
  });
  await fc.assert(
    fc.asyncProperty(sides, async ({ marker, folder, ruleForm, nameForm }) => {
      const markers = [`exclude ${folder.normalize(ruleForm)}/`, `person ${marker.normalize(ruleForm)}`];
      const named = marker.normalize(nameForm);
      const result: Outcome = await exportOf(new Map([["keep.txt", "kept\n"]]), {
        args: ["--markers", ".docs/forms.txt"],
        async prepare(tree: string): Promise<void> {
          await Bun.write(`${tree}/.docs/forms.txt`, `${markers.join("\n")}\n`);
          await committedFile(tree, { path: `${folder.normalize(nameForm)}/private.md`, bytes: "a note\n" });
          await committedFile(tree, { path: "notes/said.md", bytes: `by ${named}\n` });
          await committedFile(tree, { path: `notes/${named}.md`, bytes: "plain\n" });
        },
      });
      const label = `${ruleForm} rule, ${nameForm} name`;
      const excludedFolder = folder.normalize("NFC");
      expect(
        result.files.filter((file) => file.normalize("NFC").startsWith(`${excludedFolder}/`)),
        label,
      ).toEqual([]);
      // The said.md text and the marker-named file are each a person hit; the latter's path is redacted.
      const people = result.hits.filter((hit) => hit.startsWith("person\t"));
      expect({ people: people.length, hasSaid: people.includes("person\tnotes/said.md") }, label).toEqual({
        people: 2,
        hasSaid: true,
      });
    }),
    { numRuns: FORM_RUNS },
  );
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
