import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { promptBlocksOf } from "./acp-prompt-blocks.policy.ts";

/*
 * What `agy` is given of a Desktop message's attachments: a plain-text document's text, an image as the file it is
 * kept in, and for anything it cannot be given, a note saying so, so a message holding only a PDF is not sent empty.
 * `agy` reads the blocks joined with nothing between them.
 */

/** Keeps an image as a file named for its kind. */
function saveImage(image: JsonRecord): string {
  return `/kept/${stringField(image, "mimeType")?.replace("/", ".")}`;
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

test("a plain-text document reaches agy as its text, titled", () => {
  const [, document] = promptBlocksOf([{ type: "text", text: "Summarize this" }, NOTES], saveImage);
  expect(stringField(document, "text")).toContain('[Attached document "notes.txt"]\na\nb');
});

test("a document's text does not run into the words around it", () => {
  const said = [{ type: "text", text: "Before" }, NOTES, { type: "text", text: "After" }];
  const read = promptBlocksOf(said, saveImage)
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
  const [image] = promptBlocksOf([{ type: "image", source }], saveImage);
  expect(stringField(image, "text")).toContain("/kept/image.jpeg");
});

test("a PDF or linked image becomes a note saying it was not given", () => {
  const blocks = promptBlocksOf(
    [
      {
        type: "document",
        title: "report.pdf",
        source: wireObject([
          ["type", "base64"],
          ["media_type", "application/pdf"],
          ["data", "JVBE"],
        ]),
      },
      { type: "image", source: { type: "url", url: "https://example.test/a.png" } },
    ],
    saveImage,
  );
  expect(blocks.map((block) => stringField(block, "text")?.trim())).toEqual([
    '[The user attached a document "report.pdf" (application/pdf) in Claude Desktop; this agent could not be given it. Ask for it as text if you need it.]',
    "[The user attached an image (url) in Claude Desktop; this agent could not be given it. Ask for it as text if you need it.]",
  ]);
});
