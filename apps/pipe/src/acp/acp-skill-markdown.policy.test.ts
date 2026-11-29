import { expect, test } from "bun:test";
import { skillBodyOf, skillDocumentOf, skillTextOfBytes } from "./acp-skill-markdown.policy.ts";

/*
 * Behavior tests for splitting a skill file into frontmatter and body, ported from Splice's SkillMarkdown cases
 * in its SkillParsingTest and SkillCatalogTest: the BOM, CRLF kept in the body, the 200-line delimiter bound, an
 * indented delimiter never closing frontmatter, a truncated read still yielding a document, and a truncated body
 * marked.
 */

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

test("splits frontmatter from the body and keeps the body's own line endings", () => {
  const document = skillDocumentOf("---\r\nname: selected\r\n---\r\n# Body\r\nNext line\r\n", false);
  expect(document).toEqual({
    frontmatter: ["name: selected"],
    body: "# Body\r\nNext line\r\n",
    isTruncated: false,
  });
});

test("a UTF-8 BOM does not hide frontmatter", () => {
  const withBom = bytesOf("\uFEFF---\nname: selected\n---\nBody\n");
  const text = skillTextOfBytes(withBom);
  expect(skillDocumentOf(text, false)).toEqual({
    frontmatter: ["name: selected"],
    body: "Body\n",
    isTruncated: false,
  });
});

test("a missing closing delimiter leaves the entire document as body", () => {
  const text = "---\nname: parsed\nuser-invocable: false\n\n# Body\n";
  expect(skillDocumentOf(text, false)).toEqual({ frontmatter: [], body: text, isTruncated: false });
});

test("a closing delimiter beyond the line cap leaves the entire document as body", () => {
  const lineCap = 200;
  const text = `---\nname: parsed\n${"  continuation\n".repeat(lineCap)}---\nBody\n`;
  expect(skillDocumentOf(text, false)).toEqual({ frontmatter: [], body: text, isTruncated: false });
});

test("a file without frontmatter is all body, and an indented delimiter never closes frontmatter", () => {
  expect(skillDocumentOf("# Title\n\nText\n", false)).toEqual({
    frontmatter: [],
    body: "# Title\n\nText\n",
    isTruncated: false,
  });
  const indented = "---\ndescription: |\n  Manual\n  ---\n  More\n---\nOnly the body.\n";
  expect(skillDocumentOf(indented, false)).toEqual({
    frontmatter: ["description: |", "  Manual", "  ---", "  More"],
    body: "Only the body.\n",
    isTruncated: false,
  });
  expect(skillDocumentOf("---\nname: x\n...\nBody\n", false).body).toBe("Body\n");
});

test("a truncated read still yields a document: frontmatter that never closed is the body", () => {
  const unclosed = "---\nname: parsed\n";
  expect(skillDocumentOf(unclosed, true)).toEqual({ frontmatter: [], body: unclosed, isTruncated: true });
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

test("a closing delimiter as the last line leaves an empty body", () => {
  expect(skillDocumentOf("---\nname: parsed\n---", false)).toEqual({
    frontmatter: ["name: parsed"],
    body: "",
    isTruncated: false,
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

test("a truncated body carries a note naming the file and its full path", () => {
  const document = { frontmatter: [], body: "Kept", isTruncated: true };
  expect(skillBodyOf(document, "/work/.claude/skills/large/SKILL.md")).toBe(
    "Kept\n\n[truncated: SKILL.md exceeds 1 MiB; read the full file at /work/.claude/skills/large/SKILL.md]",
  );
  expect(skillBodyOf({ frontmatter: [], body: "Whole", isTruncated: false }, "/x/SKILL.md")).toBe("Whole");
});
