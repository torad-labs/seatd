import { expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { committedFile, committedLink, exportOf, type Outcome } from "./_export-oss-rig.ts";
import { keyOf, nameOf, textOf } from "./export-names.ts";

/**
 * What a fourth adversarial reading found the export still got wrong: a name's key that did not give back its bytes,
 * so an excluded folder named in UTF-8 with a byte from 0x80 to 0x9F shipped, and a chain of links one longer than
 * the kernel follows taken as reaching the copy. Each runs the real export over a small git tree
 * (_export-oss-rig.ts).
 */

const PROPERTY_TESTS = 4;
const PROPERTY_TIMEOUT_MS: number = TEST_TIMEOUT_MS * PROPERTY_TESTS;
setDefaultTimeout(PROPERTY_TIMEOUT_MS);

/** How many folder names the exclusion property tries: each is a whole export. */
const FOLDER_RUNS = 12;
/** Linux follows 40 links in one lookup and refuses the 41st (MAXSYMLINKS), as the export does. */
const MOST_LINKS = 40;
/**
 * Names whose UTF-8 holds a byte from 0x80 to 0x9F, the bytes windows-1252 reads as other characters: an uppercase
 * accented letter, CJK, an emoji and a plain accented letter, beside any string fast-check makes.
 */
const AWKWARD_NAMES: readonly string[] = ["PRIVÉ", "Élan", "私的", "secret🔒", "ünder"];

/** A folder name git keeps as it is: no slash, no NUL, not empty, not `.` or `..`, and no leading dash or space. */
const FOLDER_NAME = fc
  .oneof(fc.constantFrom(...AWKWARD_NAMES), fc.string({ unit: "grapheme", minLength: 1, maxLength: 6 }))
  .map((name) => name.replaceAll("/", "_").replaceAll("\0", "_").trim())
  .filter((name) => name !== "" && name !== "." && name !== ".." && !name.startsWith("-"));

test("two invalid UTF-8 names can display alike but must survive export as distinct byte strings", () => {
  const FirstContinuation = 0x80;
  const names = [Uint8Array.of(FirstContinuation), Uint8Array.of(FirstContinuation + 1)];
  const keys = names.map(keyOf);
  expect(keys.map(textOf)).toEqual(["\uFFFD", "\uFFFD"]);
  expect(new Set(keys).size).toBe(names.length);
  expect(keys.map(nameOf)).toEqual(names);
  fc.assert(fc.property(fc.uint8Array(), (bytes) => expect(nameOf(keyOf(bytes))).toEqual(bytes)));
});

test("leaves out an excluded folder whatever UTF-8 its name holds, past 0x80 and accented capitals among them", async () => {
  await fc.assert(
    fc.asyncProperty(FOLDER_NAME, async (folder) => {
      const markers = `exclude ${folder}/\n`;
      const result: Outcome = await exportOf(new Map([["keep.txt", "kept\n"]]), {
        args: ["--markers", ".docs/folder.txt"],
        async prepare(tree: string): Promise<void> {
          await Bun.write(`${tree}/.docs/folder.txt`, markers);
          await committedFile(tree, { path: `${folder}/private.md`, bytes: "a private note\n" });
        },
      });
      expect(
        result.files.filter((file) => file.startsWith(`${folder}/`)),
        folder,
      ).toEqual([]);
      expect(result.files).toContain("keep.txt");
    }),
    { examples: [["private-records"]], numRuns: FOLDER_RUNS + 1 },
  );
});

/** Links `l1` to `l<count>` in a chain, each to the one before and `l1` to keep.txt, so `l<count>` is that deep. */
async function chained(tree: string, count: number): Promise<void> {
  let target = "keep.txt";
  for (let link = 1; link <= count; link += 1) {
    await committedLink(tree, { path: `l${link}`, target });
    target = `l${link}`;
  }
}

test("follows a chain of as many links as the kernel follows, and refuses one more", async () => {
  const pastLimit: Outcome = await exportOf(new Map([["keep.txt", "kept\n"]]), {
    async prepare(tree: string): Promise<void> {
      await chained(tree, MOST_LINKS + 1);
    },
  });
  // Each prefix is itself a tracked link. Only the deepest may be flagged.
  expect(pastLimit.files).toContain(`l${MOST_LINKS}`);
  expect(pastLimit.files).toContain(`l${MOST_LINKS + 1}`);
  expect(pastLimit.hits).toEqual([`symlink\tl${MOST_LINKS + 1}`]);
});
