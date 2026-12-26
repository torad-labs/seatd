import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { promptBlocksOf } from "./acp-prompt-blocks.policy.ts";
import type { AttachedFile } from "./agy-connection.types.ts";

/*
 * What `agy` is given of a Desktop message's attachments: a plain-text document's text, an image or any other
 * document as the file it is kept in or the link it was given as, and for anything else a note saying it was not given.
 * `agy` reads the blocks joined with nothing between them.
 */

/** Keeps a file under its kind and what it holds. */
function save({ mediaType, base64 }: AttachedFile): string {
  return `/kept/${base64}.${mediaType.replace("/", ".")}`;
}

const NOTES = {
  type: "document",
  title: "notes.txt",
  source: wireObject([
    ["type", "text"],
    ["media_type", "text/plain"],
    ["data", "a\nb"],
  ]),
};

test("a plain-text document reaches agy as its text, titled, and does not run into the words around it", () => {
  const [, document] = promptBlocksOf([{ type: "text", text: "Summarize this" }, NOTES], save);
  expect(stringField(document, "text")).toContain('[Attached document "notes.txt"]\na\nb');

  const said = [{ type: "text", text: "Before" }, NOTES, { type: "text", text: "After" }];
  const read = promptBlocksOf(said, save)
    .map((block) => stringField(block, "text"))
    .join("");
  expect(read.split("\n")).toEqual(
    expect.arrayContaining(["Before", '[Attached document "notes.txt"]', "a", "b", "After"]),
  );
});

test("an image is given as the file it is kept in", () => {
  const source = wireObject([
    ["type", "base64"],
    ["media_type", "image/jpeg"],
    ["data", "/9j/"],
  ]);
  const [image] = promptBlocksOf([{ type: "image", source }], save);
  expect(stringField(image, "text")).toContain("/kept//9j/.image.jpeg");
});

function documentOf(source: JsonRecord): JsonRecord {
  return { type: "document", title: "report.pdf", source };
}

function wordsOf(blocks: readonly JsonRecord[]): readonly (string | undefined)[] {
  return promptBlocksOf(blocks, save).map((block) => stringField(block, "text")?.trim());
}

test("a PDF is given as the file it is kept in", () => {
  const source = wireObject([
    ["type", "base64"],
    ["media_type", "application/pdf"],
    ["data", "JVBE"],
  ]);
  const [said] = wordsOf([documentOf(source)]);
  expect(said).toContain("/kept/JVBE.application.pdf");
  expect(said).toContain("report.pdf");
});

test("an image or a document given as a link reaches agy as that link", () => {
  const url = "https://example.test/a";
  const [image, document] = wordsOf([
    { type: "image", source: { type: "url", url } },
    documentOf({ type: "url", url }),
  ]);
  expect(image).toContain(url);
  expect(document).toContain(url);
});

test("an attachment with neither a file nor a link is said to be missing, so the message is not sent empty", () => {
  const [said] = wordsOf([documentOf({ type: "file" })]);
  expect(said).toContain("report.pdf");
  expect(said).toContain("could not be given it");
});
