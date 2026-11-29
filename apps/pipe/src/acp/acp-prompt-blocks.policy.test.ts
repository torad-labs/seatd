import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import { promptBlocksOf } from "./acp-prompt-blocks.policy.ts";

/*
 * What `agy` is given of a Desktop message's attachments: a plain-text document's text, an image when it takes
 * images, and for anything it cannot be given, a note saying so, so a message holding only a PDF is not sent empty.
 */

test("a plain-text document reaches agy as its text, titled", () => {
  const blocks = promptBlocksOf(
    [
      { type: "text", text: "Summarize this" },
      {
        type: "document",
        title: "notes.txt",
        source: wireObject([
          ["type", "text"],
          ["media_type", "text/plain"],
          ["data", "a\nb"],
        ]),
      },
    ],
    { canTakeImages: true },
  );
  expect(blocks).toEqual([
    { type: "text", text: "Summarize this" },
    { type: "text", text: '[Attached document "notes.txt"]\na\nb' },
  ]);
});

test("a PDF, a linked image, or an image agy cannot take becomes a note saying it was not given", () => {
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
    { canTakeImages: true },
  );
  expect(blocks.map((block) => block.text)).toEqual([
    '[The user attached a document "report.pdf" (application/pdf) in Claude Desktop; this agent could not be given it. Ask for it as text if you need it.]',
    "[The user attached an image (url) in Claude Desktop; this agent could not be given it. Ask for it as text if you need it.]",
  ]);
  const image = {
    type: "image",
    source: wireObject([
      ["type", "base64"],
      ["media_type", "image/jpeg"],
      ["data", "/9j/"],
    ]),
  };
  expect(promptBlocksOf([image], { canTakeImages: true })).toEqual([
    { type: "image", mimeType: "image/jpeg", data: "/9j/" },
  ]);
  expect(promptBlocksOf([image], { canTakeImages: false })[0]?.text).toContain("an image (image/jpeg)");
});
