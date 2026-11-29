import { expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { awsKey } from "./_export-oss-key.ts";
import { exportOf, isWithoutGitleaks, redactedAs } from "./_export-oss-rig.ts";

/**
 * That a credential anywhere in a large file is found, in the copy and in a decoded view alike. gitleaks reads a file
 * in fragments that share no byte, and one cut through a credential hides it from every fragment. Without a blank line
 * to cut at, gitleaks 8.30.1 cuts after byte 125,000 (a read of 100,000 and a look of 25,000 further for a blank
 * line), then every 28,672 (what its 4,096-byte reader holds after a look, and a look). The key is put across one of
 * those cuts, at any place in it, in a file of any length past it, so a check that hands gitleaks whole files fails.
 */

/** A property runs the export once a case, so it is given the time of several tests. */
const PROPERTY_TESTS = 4;
setDefaultTimeout(TEST_TIMEOUT_MS * PROPERTY_TESTS);

const FIRST_CUT = 125_000;
const LATER_CUTS = 28_672;
/** How many of gitleaks' cuts the key may be put across. */
const CUTS = 3;
/** What stands before the key on its line. */
const LEAD = "AWS_ACCESS_KEY_ID=";
const KEY_LENGTH = 20;
/** Where the recording's two chunks cut the key, so only the stream they make, decoded, holds it whole. */
const CHUNK_CUT = 10;
/** The longest run of a filler line before its line feed. */
const LINE = 63;
/** How many whole exports the property runs. */
const RUNS = 4;
const LONGEST_TAIL = 40_000;

/** `length` bytes of plain lines that end in a line feed and hold no blank line, so gitleaks finds no place to cut. */
function filler(length: number): string {
  return Array.from({ length }, (_, at) => {
    const isLast = at === length - 1;
    const isLineEnd = at % (LINE + 1) === LINE && at < length - 2;
    if (isLast || isLineEnd) {
      return "\n";
    }
    return "x";
  }).join("");
}

/** A text whose key starts `before` bytes ahead of byte `cut`, so the cut falls inside it, with `tail` bytes after. */
function textAcross({
  key,
  cut,
  before,
  tail,
}: {
  key: string;
  cut: number;
  before: number;
  tail: number;
}): string {
  return `${filler(cut - before - LEAD.length)}${LEAD}${key}\n${filler(tail)}`;
}

test("finds a credential however a large file is cut, in the copy and in a decoded view", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: CUTS - 1 }),
      fc.integer({ min: 1, max: KEY_LENGTH - 1 }),
      fc.integer({ min: 2, max: LONGEST_TAIL }),
      async (which, before, tail) => {
        const key = awsKey();
        const text = textAcross({ key, cut: FIRST_CUT + which * LATER_CUTS, before, tail });
        // The same text as a recording's stream, in two base64 chunks that cut the key: gitleaks decodes each chunk
        // apart, so only the export's decoded view, which starts with the stream joined, holds the key whole.
        const chunkCut = text.indexOf(key) + CHUNK_CUT;
        const chunks = [text.slice(0, chunkCut), text.slice(chunkCut)];
        const tracked = new Map([
          ["fixtures/large.txt", text],
          [
            "fixtures/large.json",
            JSON.stringify(chunks.map((chunk) => new TextEncoder().encode(chunk).toBase64())),
          ],
        ]);
        const result = await exportOf(tracked);
        const found = [
          `gitleaks:aws-access-token\t${redactedAs("credential", "fixtures/large.json")}`,
          `gitleaks:aws-access-token\t${redactedAs("credential", "fixtures/large.txt")}`,
        ].sort();
        // With the stand-in gitleaks, which finds nothing, nothing is expected.
        const expected = [found, []][Number(isWithoutGitleaks)] ?? found;
        expect(result.hits.filter((hit) => hit.startsWith("gitleaks:")).sort()).toEqual(expected);
        expect(result.printed).not.toContain(key.slice("AKIA".length));
      },
    ),
    { numRuns: RUNS },
  );
});

/** A long folder name, under the 255 bytes a file system holds in one. */
const FOLDER_NAME_LENGTH = 200;
const FOLDER = "z".repeat(FOLDER_NAME_LENGTH);
/** How deep the folder nests: its paths, under the test's own folder, stay inside macOS's limit of 1,024 bytes. */
const DEPTH = 4;
/** How many files the long folder holds, so the list of paths runs well past one piece of it. */
const LONG_PATHS = 150;

test("finds a credential in a path far down a long list of paths, and names that path", async () => {
  const key = awsKey();
  const folder = Array.from({ length: DEPTH }, () => FOLDER).join("/");
  const named = `${folder}/zz-${key}.txt`;
  // The long folder sorts after every other path, and the named file last in it, so its line lies past 100,000 bytes.
  const tracked = new Map([
    ...Array.from({ length: LONG_PATHS }, (_, at): [string, string] => [`${folder}/file-${at}.txt`, "x\n"]),
    [named, "x\n"],
  ]);
  const result = await exportOf(tracked);
  const found = [`gitleaks:aws-access-token\t${redactedAs("credential", named)}`];
  const expected = [found, []][Number(isWithoutGitleaks)] ?? found;
  expect(result.hits.filter((hit) => hit.startsWith("gitleaks:"))).toEqual(expected);
  expect(result.printed).not.toContain(key.slice("AKIA".length));
});

/** Where tar's mark lies in a file, one of the marks gitleaks skips a file as binary for. */
const TAR_MARK_AT = 257;

test("reads a decoded view that begins like a binary file", async () => {
  const key = awsKey();
  // The stream begins as a Windows program does, and holds tar's mark where a tar archive does: gitleaks skips a file
  // with either as binary, and a view written as it decodes would be skipped whole.
  const start = `MZ${"x".repeat(TAR_MARK_AT - "MZ".length)}ustar\n`;
  const text = `${start}${LEAD}${key}\n`;
  const chunkCut = text.indexOf(key) + CHUNK_CUT;
  const chunks = [text.slice(0, chunkCut), text.slice(chunkCut)];
  const tracked = new Map([
    [
      "fixtures/binary-start.json",
      JSON.stringify(chunks.map((chunk) => new TextEncoder().encode(chunk).toBase64())),
    ],
  ]);
  const result = await exportOf(tracked);
  const found = [`gitleaks:aws-access-token\t${redactedAs("credential", "fixtures/binary-start.json")}`];
  const expected = [found, []][Number(isWithoutGitleaks)] ?? found;
  expect(result.hits.filter((hit) => hit.startsWith("gitleaks:"))).toEqual(expected);
});
