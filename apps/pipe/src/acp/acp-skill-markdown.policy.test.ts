import { expect, test } from "bun:test";
import { skillBodyOf, skillDocumentOf, skillTextOfBytes } from "./acp-skill-markdown.policy.ts";

test("a truncated read still yields a document: frontmatter that never closed is the body", () => {
  const unclosed = "---\nname: parsed\n";
  const raw = skillDocumentOf(unclosed, true);
  expect(raw).toEqual({ frontmatter: [], body: unclosed, isTruncated: true });
  expect(skillBodyOf(raw, "/repo/example/SKILL.md")).toBe(
    `${unclosed}\n\n[truncated: this is only the start of SKILL.md; read the full file at /repo/example/SKILL.md]`,
  );
  // The closing delimiter was read but nothing below it, so the body is empty rather than the document lost.
  expect(skillDocumentOf("---\nname: parsed\n---", true)).toEqual({
    frontmatter: ["name: parsed"],
    body: "",
    isTruncated: true,
  });
  expect(skillDocumentOf("---\nname: parsed\n---\nPartial body", true)).toEqual({
    frontmatter: ["name: parsed"],
    body: "Partial body",
    isTruncated: true,
  });
});

test("decoding drops a character the byte bound cut in two and replaces an invalid byte", () => {
  const byteA = 0x61;
  const byteB = 0x62;
  const cutByte = 0xc3;
  const invalidByte = 0xff;
  expect(skillTextOfBytes(new Uint8Array([byteA, cutByte]))).toBe("a");
  expect(skillTextOfBytes(new Uint8Array([byteA, invalidByte, byteB]))).toBe("a�b");
});
