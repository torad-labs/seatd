import { expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { awsKey } from "./_export-oss-key.ts";
import {
  committedFile,
  exportOf,
  isWithoutGitleaks,
  type Outcome,
  PERSON,
  redactedAs,
} from "./_export-oss-rig.ts";

/**
 * That no encoding hides a marker or a credential from the export, as an adversarial reading found some did: a
 * property over each encoding and each place a file can lie, and the cases that stand alone. Each runs the real
 * export over a small git tree (_export-oss-rig.ts). PERSON is the marker throughout, and no report may print it.
 */

/** A property runs the export once a case, so it is given the time of several tests. */
const PROPERTY_TESTS = 4;
const PROPERTY_TIMEOUT_MS: number = TEST_TIMEOUT_MS * PROPERTY_TESTS;
setDefaultTimeout(PROPERTY_TIMEOUT_MS);

const HEX = 16;
const HEX_BYTE_DIGITS = 2;
const UNICODE_DIGITS = 4;
/** Where a recording's two chunks cut the person's name, so neither holds it whole. */
const NAME_CUT = 3;
/** Where the split credential's two chunks cut it, so neither holds it whole. */
const KEY_CUT = 10;
/** How many encodings and places the property tries: each is a whole export. */
const ENCODING_RUNS = 12;
/** A binary file's bytes before the marker, past any probe of a file's start, then the NUL that makes it binary. */
const BINARY_LEAD = 8000;
const NOT_TEXT = 0xff;

const encoder = new TextEncoder();

/** Every byte of `text` percent-encoded, as a URI can carry it. */
function percentAll(text: string): string {
  return [...encoder.encode(text)]
    .map((byte) => `%${byte.toString(HEX).padStart(HEX_BYTE_DIGITS, "0")}`)
    .join("");
}

function base64(text: string): string {
  return encoder.encode(text).toBase64();
}

/** `text` with its first letter written as a JSON \u escape. */
function escapedFirst(text: string): string {
  return `\\u${(text.codePointAt(0) ?? 0).toString(HEX).padStart(UNICODE_DIGITS, "0")}${text.slice(1)}`;
}

/** A way of hiding a marker in a file's text. */
type Encoding = (marker: string) => string;

/** Each way a marker was hidden, by what it is: chunks of a stream, base64 inside base64, an escape, an encoding. */
const ENCODINGS: readonly Encoding[] = [
  (marker: string): string =>
    JSON.stringify([
      base64(`cd /home/${marker.slice(0, NAME_CUT)}`),
      base64(`${marker.slice(NAME_CUT)}/work\n`),
    ]),
  (marker: string): string => JSON.stringify([base64(base64(marker))]),
  (marker: string): string => `blob: ${base64(base64(base64(marker)))}\n`,
  (marker: string): string => JSON.stringify([base64(marker)]),
  (marker: string): string => `{"k":"${escapedFirst(marker)}","k":"x"}`,
  (marker: string): string => `{"a":1}\n{"b":"${escapedFirst(marker)}"}\n`,
  (marker: string): string => `see ${percentAll(`/home/${marker}/work`)}\n`,
  (marker: string): string =>
    `\u001b]8;;file://box${percentAll(`/home/${marker}/work`)}\u0007link\u001b]8;;\u0007\n`,
];
const PLACES = [
  "fixtures/screen-corpus/session.json",
  "fixtures/other/data.json",
  "notes/log.jsonl",
  "src/a.txt",
];

test("finds a marker however it is encoded, wherever the file lies", async () => {
  const encoding = fc.integer({ min: 0, max: ENCODINGS.length - 1 });
  await fc.assert(
    fc.asyncProperty(encoding, fc.constantFrom(...PLACES), async (index, path) => {
      const result: Outcome = await exportOf(new Map([[path, ENCODINGS[index]?.(PERSON) ?? ""]]));
      expect(result.hits, `encoding ${index} at ${path}`).toContain(`person\t${path}`);
      expect(result.printed).not.toContain(PERSON);
    }),
    { numRuns: ENCODING_RUNS },
  );
});

test("finds a marker in UTF-16 past the start of a binary file, and reports the binary", async () => {
  const utf16 = [...PERSON].flatMap((letter) => [letter.codePointAt(0) ?? 0, 0]);
  const bytes = Uint8Array.from([...new Uint8Array(BINARY_LEAD).fill(NOT_TEXT), 0, ...utf16]);
  const result: Outcome = await exportOf(new Map(), {
    async prepare(tree: string): Promise<void> {
      await committedFile(tree, { path: "assets/blob.bin", bytes });
    },
  });
  expect(result.hits).toEqual(["binary\tassets/blob.bin", "person\tassets/blob.bin"]);
});

test("runs gitleaks over the decoded views and the paths, so a split or named credential is found", async () => {
  const key = awsKey();
  const split = JSON.stringify([
    base64(`AWS_ACCESS_KEY_ID=${key.slice(0, KEY_CUT)}`),
    base64(`${key.slice(KEY_CUT)}\n`),
  ]);
  const tracked = new Map([
    ["fixtures/screen-corpus/session.json", split],
    [`fixtures/${key}.txt`, "x\n"],
  ]);
  const result: Outcome = await exportOf(tracked);
  // A path a credential is found in is printed as a hash of it, whether the path or the file holds it, and a key in
  // a file's name is reported under that file's own path, found by its line in the path list.
  const found = [
    `gitleaks:aws-access-token\t${redactedAs("credential", `fixtures/${key}.txt`)}`,
    `gitleaks:aws-access-token\t${redactedAs("credential", "fixtures/screen-corpus/session.json")}`,
  ].sort();
  // With the stand-in gitleaks, which finds nothing, nothing is expected.
  const expected = [found, []][Number(isWithoutGitleaks)] ?? found;
  expect(result.hits.filter((hit) => hit.startsWith("gitleaks:")).sort()).toEqual(expected);
  expect(result.printed).not.toContain(key.slice("AKIA".length));
});

/** A base64 form the sweep must read: padded or not, standard or URL-safe. */
function base64Form(
  bytes: Uint8Array,
  { isUrlSafe, isPadded }: { isUrlSafe: boolean; isPadded: boolean },
): string {
  let text = bytes.toBase64();
  if (isUrlSafe) {
    text = text.replaceAll("+", "-").replaceAll("/", "_");
  }
  if (!isPadded) {
    text = text.replaceAll("=", "");
  }
  return text;
}

/** UTF-16's byte order mark, little end first, which marks a decoded payload as UTF-16. */
const UTF16LE_MARK: readonly number[] = [NOT_TEXT, NOT_TEXT - 1];

/** How many encoded payloads the closure property tries: each is a whole export. */
const CLOSURE_RUNS = 24;
/** The deepest layering the closure property composes, within the views' bound of four. */
const MOST_LAYERS = 3;

test("finds a marker through base64 in any form, percent-encoding around it, and a UTF-16 payload, composed", async () => {
  // Each layer wraps the one inside: base64 (URL-safe or not, padded or not), percent-encoding, or UTF-16 with a BOM.
  const layer = fc.record({
    kind: fc.constantFrom("base64", "percent", "utf16"),
    isUrlSafe: fc.boolean(),
    isPadded: fc.boolean(),
  });
  await fc.assert(
    fc.asyncProperty(fc.array(layer, { minLength: 1, maxLength: MOST_LAYERS }), async (layers) => {
      let bytes = encoder.encode(`see ${PERSON} here`);
      for (const { kind, isUrlSafe, isPadded } of layers) {
        if (kind === "percent") {
          bytes = encoder.encode(percentAll(new TextDecoder().decode(bytes)));
        } else if (kind === "utf16") {
          const text = new TextDecoder().decode(bytes);
          const units = [...text].flatMap((letter) => [letter.codePointAt(0) ?? 0, 0]);
          bytes = encoder.encode(
            base64Form(Uint8Array.from([...UTF16LE_MARK, ...units]), { isUrlSafe, isPadded }),
          );
        } else {
          bytes = encoder.encode(base64Form(bytes, { isUrlSafe, isPadded }));
        }
      }
      const payload = `data: ${new TextDecoder().decode(bytes)}\n`;
      const result: Outcome = await exportOf(new Map([["notes/payload.txt", payload]]));
      expect(result.hits, JSON.stringify(layers)).toContain("person\tnotes/payload.txt");
    }),
    { numRuns: CLOSURE_RUNS },
  );
});
