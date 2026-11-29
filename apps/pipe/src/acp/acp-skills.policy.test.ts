import { expect, test } from "bun:test";
import { skillBodyOf, skillDocumentOf, skillTextOfBytes } from "./acp-skill-markdown.policy.ts";
import {
  commandOfLocalSkill,
  menuDescriptionOf,
  mergeSlashCommands,
  skillItemOf,
  winningSkillsOf,
} from "./acp-skills.policy.ts";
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
    indexPath: FILE,
    unaccountedFile: undefined,
    fallbackName: "from-folder",
  });
}

test("reads name, an inline description and argument-hint from frontmatter", () => {
  const text = [
    "---",
    "name: campaign",
    'description: "Run a campaign: plan, ship"',
    "argument-hint: <goal>",
    "---",
    "Body",
  ].join("\n");
  expect(commandOfLocalSkill(skillOf(text))).toEqual({
    name: "campaign",
    description: "Run a campaign: plan, ship",
    hint: "<goal>",
    body: "Body",
    folder: FOLDER,
  });
});

test("folds a >- block description and a | block's lines into one line each", () => {
  const folded = [
    "---",
    "name: review",
    "description: >-",
    "  Reviews the change",
    "  against its brief.",
    "---",
  ].join("\n");
  const literal = ["---", "description: |", "  First line", "  Second line", "---"].join("\n");
  expect(skillOf(folded).description).toBe("Reviews the change against its brief.");
  expect(skillOf(literal).description).toBe("First line Second line");
});

test("quoted scalars fold continuation lines and only unescaped quotes close them", () => {
  const skill = skillOf(
    [
      "---",
      "description: 'Astro middleware,",
      "  API routes. It''s",
      "  SSR.'",
      'argument-hint: "Use \\"first\\"',
      '  then C:\\\\work"',
      "---",
      "# Skill body",
    ].join("\n"),
  );
  expect(skill.description).toBe("Astro middleware, API routes. It's SSR.");
  expect(skill.hint).toBe('Use "first" then C:\\work');
  expect(skill.body).toBe("# Skill body");
});

test("a UTF-8 BOM does not hide frontmatter", () => {
  const skill = skillOf("\uFEFF---\r\nname: selected\r\ndescription: From frontmatter\r\n---\r\n# Body\r\n");
  expect(skill.name).toBe("selected");
  expect(skill.description).toBe("From frontmatter");
  expect(skill.body).toBe("# Body\r\n");
});

test("a missing closing delimiter leaves the entire document as body", () => {
  const markdown = "---\nname: parsed\nuser-invocable: false\n\n# Body\n";
  const skill = skillOf(markdown);
  expect(skill.name).toBe("from-folder");
  expect(menuDescriptionOf(skill)).toBe("---");
  expect(skill.body).toBe(markdown);
});

test("a closing delimiter beyond the line cap leaves the entire document as body", () => {
  const lineCap = 200;
  const markdown = `---\nname: parsed\n${"  continuation\n".repeat(lineCap)}---\nBody\n`;
  const skill = skillOf(markdown);
  expect(skill.name).toBe("from-folder");
  expect(skill.body).toBe(markdown);
});

test("falls back to the folder name and the body's first line without frontmatter", () => {
  const skill = skillOf("\n# Deploy the site\n\nSteps follow.");
  expect(skill.name).toBe("from-folder");
  expect(menuDescriptionOf(skill)).toBe("Deploy the site");
  expect(skill.hint).toBe("");
  expect(skill.body).toBe("\n# Deploy the site\n\nSteps follow.");
});

test("the fallback skips bare heading markers and preserves hashtags", () => {
  expect(menuDescriptionOf(skillOf("\n###\n  #hashtag in the body\n"))).toBe("#hashtag in the body");
});

test("a long fallback ends with an ellipsis without cutting a Unicode character", () => {
  const longLead = 248;
  const line = `${"x".repeat(longLead)}🦉 and more content`;
  const skill = skillOf(`###### ${line}`);
  expect(menuDescriptionOf(skill)).toBe(`${"x".repeat(longLead)}🦉…`);
  expect(skill.body).toBe(`###### ${line}`);
});

test("a YAML comment ends a plain scalar while a hash inside a word or quotes is text", () => {
  const skill = skillOf(
    [
      "---",
      "name: commented # the folder name stays out of it",
      "description: Use C# here # note",
      'argument-hint: "<a # b>" # after the quote',
      "user-invocable: FALSE # model only",
      "disable-model-invocation: True # person only",
      "---",
      "Body",
    ].join("\n"),
  );
  expect(skill.name).toBe("commented");
  expect(skill.description).toBe("Use C# here");
  expect(skill.hint).toBe("<a # b>");
  expect([skill.isUserInvocable, skill.isModelInvocable]).toEqual([false, false]);
});

test("a comment on a continuation line ends a plain scalar", () => {
  const folded = skillOf("---\ndescription: first a#b\n  second # stop\n  third\n---\nBody line\n");
  expect(folded.description).toBe("first a#b second");
});

test("a hash at the start of a value leaves it empty", () => {
  const empty = skillOf(
    "---\ndescription: # nothing here\nuser-invocable: true # still typeable\n---\n# Heading\n",
  );
  expect(menuDescriptionOf(empty)).toBe("Heading");
  expect([empty.isUserInvocable, empty.isModelInvocable]).toEqual([true, true]);
});

test("a value on the line below an empty key is read as quoted, block or plain where it starts", () => {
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
      '  "fAlSe" # model only',
      "disable-model-invocation:",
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

test("a comment line between a key and its value is skipped at any indent", () => {
  const skill = skillOf(
    [
      "---",
      "user-invocable:",
      "  # Model only",
      '  "fAlSe"',
      "disable-model-invocation:",
      "# Person only",
      "  'TrUe'",
      "description: first",
      "  # between continuation lines",
      "  second",
      "---",
      "Body",
    ].join("\n"),
  );
  expect([skill.isUserInvocable, skill.isModelInvocable]).toEqual([false, false]);
  expect(skill.description).toBe("first second");
});

test("a comment line inside a block or a multi-line quoted value is its text", () => {
  const skill = skillOf(
    [
      "---",
      "description: |",
      "  line one",
      "  # kept in the block",
      "  line two",
      'argument-hint: "first',
      "  # kept in the quotes",
      '  last"',
      "---",
      "Body",
    ].join("\n"),
  );
  expect(skill.description).toBe("line one # kept in the block line two");
  expect(skill.hint).toBe("first # kept in the quotes last");
});

test("only a space or tab before a hash starts a comment", () => {
  const skill = skillOf("---\ndescription: Keep\u00A0#reference\targument-free\t# tab comment\n---\nBody\n");
  expect(skill.description).toBe("Keep\u00A0#reference\targument-free");
});

test("frontmatter flags mark who may invoke the skill", () => {
  const text = ["---", "name: internal", "user-invocable: false", "description: helper only", "---"].join(
    "\n",
  );
  const skill = skillOf(text);
  expect(skill.isUserInvocable).toBe(false);
  expect(skill.isModelInvocable).toBe(true);
});

test("an indented delimiter in a block scalar never closes frontmatter", () => {
  for (const delimiter of ["---", "..."]) {
    const skill = skillOf(
      `---\ndescription: |\n  Manual\n  ${delimiter}\n  More\ndisable-model-invocation: true\n---\nOnly the body.\n`,
    );
    expect(skill.description).toBe(`Manual ${delimiter} More`);
    expect(skill.isModelInvocable).toBe(false);
    expect(skill.body).toBe("Only the body.\n");
  }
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

test("keeps agy's commands first and each name once", () => {
  const merged = mergeSlashCommands(
    [{ name: "compact", description: "agy", hint: "" }],
    [
      { name: "compact", description: "disk", hint: "" },
      { name: "campaign", description: "skill", hint: "" },
      { name: "campaign", description: "lower precedence", hint: "" },
    ],
  );
  expect(merged.map((entry) => `${entry.name}:${entry.description}`)).toEqual([
    "compact:agy",
    "campaign:skill",
  ]);
});
