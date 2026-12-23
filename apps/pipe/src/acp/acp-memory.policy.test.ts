import { expect, test } from "bun:test";
import { claudeMemorySectionOf, createMemorySection, memoryImportsOf } from "./acp-memory.policy.ts";
import { ruleBodyOf } from "./acp-memory-rules.policy.ts";

/*
 * The `@` imports a memory file makes, read by Claude Code 2.1.331's grammar: none in code, a fence closing only on
 * its own mark at least as long, a bare `@README` or `@docs/x.md` taken, and a `#` fragment cut off.
 */

test("imports resume only after a matching fence and ignore spans, comments and mail-like names", () => {
  const text = [
    "````md",
    "```ts",
    "@inside-inner.md",
    "```",
    "@still-inside.md",
    "````",
    "@README",
    "~~~",
    "```",
    "@hidden.md",
    "~~~",
    "Read `@span.md` <!-- @comment.md --> and @docs/git.md#setup, @./a\\ b.md and @~/x.md",
    "and @/etc/y.md; not @@z, @#tag or a@b.c",
  ].join("\n");
  // A trailing semicolon stays part of the path, as Claude Code reads it.
  expect(memoryImportsOf(text)).toEqual(["README", "docs/git.md", "./a b.md", "~/x.md", "/etc/y.md;"]);
});

test("unconditional frontmatter, including empty scopes, is stripped", () => {
  expect(ruleBodyOf("\u{FEFF}---\r\npaths: [] # no restriction\r\nglobs:\r\n---\r\nKeep.\r\n")).toBe(
    "Keep.\r\n",
  );
  for (const frontmatter of [
    "paths:",
    "paths: []",
    "paths: ~",
    'paths: ""',
    "other:\n  paths: [a]",
    "description: |\n  paths: [a]",
    "description: a: b",
  ]) {
    expect(ruleBodyOf(`---\n${frontmatter}\n---\nKeep.`), frontmatter).toBe("Keep.");
  }
});

test("nonempty top-level paths or globs make a rule scoped even if unrelated metadata is invalid", () => {
  for (const frontmatter of [
    "paths:\n  - src/**",
    "paths:\n- src/**",
    'paths: []\n"globs": "**/*.ts"',
    "{paths: [src/**]}",
    "description: Testing: always run bun test\npaths: src/**",
    "globs: [unclosed",
    "? paths\n: [src/**]",
    "!!str paths: [src/**]",
    "&k paths: [src/**]",
    "base: &b\n  paths: [src/**]\n<<: *b",
    "<<: {paths: [src/**]}",
    "# scope\n{paths: [src/**]}",
    "{paths: [src/**], x: [unclosed}",
    "paths: |\n  # src/**",
    "- paths",
    "paths: {}",
  ]) {
    expect(ruleBodyOf(`---\n${frontmatter}\n---\nSkip.`), frontmatter).toBeUndefined();
  }
  expect(ruleBodyOf("---\ndescription: Testing: always run bun test\n---\nKeep.")).toBe("Keep.");
});

test("scope checks shared YAML aliases without expanding their contents", () => {
  const levels = 12;
  const referencesPerLevel = 8;
  const metadata = ["layer0: &a0 [src/**]"];
  for (let level = 1; level <= levels; level += 1) {
    const previous = `*a${level - 1}`;
    const aliases = Array.from({ length: referencesPerLevel }, () => previous).join(", ");
    metadata.push(`layer${level}: &a${level} [${aliases}]`);
  }
  metadata.push(`paths: *a${levels}`);
  expect(ruleBodyOf(`---\n${metadata.join("\n")}\n---\nSkip.`)).toBeUndefined();
});

test("only a leading delimiter opens scope; a missing or decorated close cannot expose a scoped rule", () => {
  const scoped = "---\npaths: [src/**]\n";
  const text = `Rule text\n${scoped}---\n`;
  expect(ruleBodyOf(text)).toBe(text);
  expect(ruleBodyOf("---\nRule text\n")).toBe("---\nRule text\n");
  expect(ruleBodyOf(scoped)).toBeUndefined();
  for (const closing of ["--- # end", " ---", "---x"]) {
    expect(ruleBodyOf(`${scoped}${closing}\nSkip.`)).toBeUndefined();
  }
  expect(ruleBodyOf("---\ndescription: My rule\n ---\nKeep.")).toBe("Keep.");
  expect(ruleBodyOf("---\ndescription: My rule\n--- # end\nKeep.")).toBe("# end\nKeep.");
  expect(ruleBodyOf("---\ndescription: My rule\n---x\nKeep.")).toBe("x\nKeep.");
});

test("the rendered memory stays within 512 KiB even with many tiny files under long paths", () => {
  const memory = createMemorySection();
  const directoryLength = 80;
  const depth = 4;
  const longPath = `/repo/.claude/rules${`/${"é".repeat(directoryLength)}`.repeat(depth)}`;
  const ruleCount = 1024;
  const sectionCap = 524_288;
  for (let i = 0; i < ruleCount; i += 1) {
    memory.append({ path: `${longPath}/${i}.md`, type: "Project", text: "x" });
  }
  const rendered = claudeMemorySectionOf(memory.files);
  expect(rendered).toContain(longPath);
  expect(memory.hasReachedLimit).toBe(true);
  expect(memory.files.length).toBeLessThan(ruleCount);
  expect(new TextEncoder().encode(rendered).byteLength).toBeLessThanOrEqual(sectionCap);
});
