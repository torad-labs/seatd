import { expect, test } from "bun:test";
import { skillBodyOf, skillDocumentOf, skillTextOfBytes } from "./acp-skill-markdown.policy.ts";
import { commandOfLocalSkill, menuDescriptionOf, skillItemOf, winningSkillsOf } from "./acp-skills.policy.ts";
import type { LocalSkillItem } from "./acp-skills.types.ts";

/*
 * Behavior tests for reading what a skill or command file says about itself, ported from Splice's SkillParsingTest:
 * quoted scalars folded with their escapes, plain values ended by a YAML comment, a hash in a word kept, values that
 * begin below an empty key, block scalars, the body-derived fallback summary, and the 250-code-point cap.
 */

const FILE = "/work/.claude/skills/from-folder/SKILL.md";
const FOLDER = "/work/.claude/skills/from-folder";
const ROOT = "/work/.claude/skills";

/** The skill a `from-folder` SKILL.md holding `markdown` describes, as the catalog reads one. */
function skillOf(markdown: string): LocalSkillItem {
  const text = skillTextOfBytes(new TextEncoder().encode(markdown));
  const metadata = skillDocumentOf(text, false);
  return skillItemOf({
    metadata,
    body: skillBodyOf(metadata, FILE),
    file: FILE,
    folder: FOLDER,
    root: ROOT,
    source: "project",
    indexPath: FILE,
    unaccountedFile: undefined,
    fallbackName: "from-folder",
  });
}

test("BOM and CRLF allow folded and escaped quotes in frontmatter without normalizing body line endings", () => {
  const text = [
    "\uFEFF---",
    "name: campaign",
    "description: 'Astro middleware,",
    "  API routes. It''s",
    "  SSR.'",
    'argument-hint: "Use \\"first\\"',
    "  # kept in the quotes",
    '  then C:\\\\work"',
    "...",
    "Body",
    "Next line",
    "",
  ].join("\r\n");
  expect(commandOfLocalSkill(skillOf(text))).toEqual({
    name: "campaign",
    source: "project",
    description: "Astro middleware, API routes. It's SSR.",
    hint: 'Use "first" # kept in the quotes then C:\\work',
    body: "Body\r\nNext line\r\n",
    folder: FOLDER,
  });
});

test("unclosed frontmatter remains raw body even when a delimiter appears past the line cap", () => {
  const markdown = "---\nname: parsed\nuser-invocable: false\n\n# Body\n";
  const unclosed = skillOf(markdown);
  expect(unclosed.name).toBe("from-folder");
  expect(menuDescriptionOf(unclosed)).toBe("---");
  expect(unclosed.body).toBe(markdown);

  const lineCap = 200;
  const head = markdown + "  continuation\n".repeat(lineCap - markdown.split("\n").length);
  expect(skillOf(`${head}---\nBody\n`).body).toBe("Body\n");
  const extended = `${head}  continuation\n---\nBody\n`;
  const late = skillOf(extended);
  expect(late.name).toBe("from-folder");
  expect(late.body).toBe(extended);
});

test("a comment-only description keeps the same clipped heading fallback as a bare document", () => {
  const padding = 247;
  const lead = `#${"x".repeat(padding)}\u{1F989}`;
  const body = `\n###\n  ${lead} and more content\nNext line`;
  const bare = commandOfLocalSkill(skillOf(body));
  expect(bare).toEqual({
    name: "from-folder",
    source: "project",
    description: `${lead}…`,
    hint: "",
    body,
    folder: FOLDER,
  });
  const empty = skillOf(
    `---\ndescription: # nothing here\nuser-invocable: true # still typeable\n---\n###### ${lead} and more content\n`,
  );
  expect(menuDescriptionOf(empty)).toBe(bare.description);
  expect([empty.isUserInvocable, empty.isModelInvocable]).toEqual([true, true]);
});

test("a YAML comment ends a plain scalar while a hash inside a word or quotes is text", () => {
  const skill = skillOf(
    [
      "---",
      "name: commented # the folder name stays out of it",
      "description: Use C# here",
      "  # between continuation lines",
      "  Keep\u00A0#reference\targument-free\t# stop",
      "  not part of the description",
      'argument-hint: "<a # b>" # after the quote',
      "user-invocable: FALSE # model only",
      "disable-model-invocation: True # person only",
      "---",
      "Body",
    ].join("\n"),
  );
  expect(skill.name).toBe("commented");
  expect(skill.description).toBe("Use C# here Keep\u00A0#reference\targument-free");
  expect(skill.hint).toBe("<a # b>");
  expect([skill.isUserInvocable, skill.isModelInvocable]).toEqual([false, false]);
});

test("below an empty key a value starts after comments of any indent and retains its quoting", () => {
  const skill = skillOf(
    [
      "---",
      "name:",
      "  moved # the folder name stays out of it",
      "description:  # the value follows",
      '  "Use # here,',
      '  then more" # after quote',
      "argument-hint:",
      "  '<it''s>'",
      "user-invocable:",
      "  # Model only",
      '  "fAlSe" # model only',
      "disable-model-invocation:",
      "# Person only",
      "  'TrUe'",
      "---",
      "Body",
    ].join("\n"),
  );
  expect(skill.name).toBe("moved");
  expect(skill.description).toBe("Use # here, then more");
  expect(skill.hint).toBe("<it's>");
  expect([skill.isUserInvocable, skill.isModelInvocable]).toEqual([false, false]);
});

test("indented delimiters and comments are text inside a block, not the end of frontmatter", () => {
  const skill = skillOf(
    [
      "---",
      "description: |",
      "  Manual",
      "  ---",
      "  # kept in the block",
      "  ...",
      "  More",
      "argument-hint: >-",
      "  Reviews the change",
      "  against its brief.",
      "disable-model-invocation: true",
      "---",
    ].join("\n"),
  );
  expect(skill.description).toBe("Manual --- # kept in the block ... More");
  expect(skill.hint).toBe("Reviews the change against its brief.");
  expect(skill.isModelInvocable).toBe(false);
  expect(skill.body).toBe("");
});

test("discovery keeps the first of each name, file and folder, and a dropped or refused entry claims nothing", () => {
  const skill = (name: string, file: string, folder?: string, unaccountedFile?: string): LocalSkillItem => ({
    name,
    description: "",
    fallbackDescription: "",
    hint: "",
    body: undefined,
    file,
    folder,
    root: ROOT,
    source: "project",
    indexPath: undefined,
    unaccountedFile,
    isUserInvocable: true,
    isModelInvocable: true,
  });
  const winners = winningSkillsOf([
    skill("alpha", "/s/alpha/SKILL.md", "/s/alpha"),
    skill("beta", "/s/alpha/SKILL.md", "/s/beta"),
    skill("beta", "/s/other/SKILL.md", "/s/other"),
    skill("alpha", "/s/third/SKILL.md", "/s/third"),
    skill("gamma", "/s/fourth/SKILL.md", "/s/alpha"),
  ]);
  expect(winners.map((winner) => winner.name)).toEqual(["alpha", "beta"]);
  expect(winners[1]?.folder).toBe("/s/other");

  // A project's refused outside link cannot claim a name, file or folder over a valid entry discovered later.
  const own = "/home/.claude/commands/eli.md";
  const shielded = winningSkillsOf([
    skill("decoy", own, "/repo/.claude/skills/decoy", own),
    skill("eli", "/private/secret.md", undefined, "/private/secret.md"),
    skill("eli", own),
  ]);
  expect(shielded.map((winner) => `${winner.name}:${winner.unaccountedFile ?? "ok"}`)).toEqual(["eli:ok"]);
});
