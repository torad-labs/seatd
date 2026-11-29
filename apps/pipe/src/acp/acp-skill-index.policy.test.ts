import { expect, test } from "bun:test";
import { skillIndexOf } from "./acp-skill-index.policy.ts";
import type { LocalSkillItem } from "./acp-skills.types.ts";

/*
 * Behavior tests for the bounded skill index a new `agy` session carries, ported from Splice's SkillIndexTest:
 * commands and `agy`-served skills stay out, a skill is named by the path its folder lets the index name it by, a
 * long description is cut to one line, and a large library ends with a count of what was left out. Which path a
 * folder gives a skill is in `acp-skill-roots.policy.test.ts`.
 */

const HEADER =
  "Local skills available (read the SKILL.md at the path when a task matches; do not load them otherwise):";

interface SkillShape {
  readonly name: string;
  readonly description: string;
  readonly fallbackDescription?: string | undefined;
  readonly folder: string | undefined;
  readonly file: string;
  readonly root: string;
  readonly indexPath: string | undefined;
  readonly unaccountedFile?: string | undefined;
  readonly isUserInvocable?: boolean | undefined;
  readonly isModelInvocable?: boolean | undefined;
}

function skillOf(shape: SkillShape): LocalSkillItem {
  return {
    name: shape.name,
    description: shape.description,
    fallbackDescription: shape.fallbackDescription ?? "",
    hint: "",
    body: undefined,
    file: shape.file,
    folder: shape.folder,
    root: shape.root,
    indexPath: shape.indexPath,
    unaccountedFile: shape.unaccountedFile,
    isUserInvocable: shape.isUserInvocable ?? true,
    isModelInvocable: shape.isModelInvocable ?? true,
  };
}

function inFolder(name: string, description: string, folder: string): LocalSkillItem {
  return skillOf({
    name,
    description,
    folder,
    file: `${folder}/SKILL.md`,
    root: folder.slice(0, folder.lastIndexOf("/")),
    indexPath: `${folder}/SKILL.md`,
  });
}

function indexOf(
  skills: readonly LocalSkillItem[],
  nativeRoots: readonly string[] = [],
  nativeSkills: readonly LocalSkillItem[] = [],
): string | undefined {
  return skillIndexOf({ skills, nativeRoots, nativeSkills });
}

test("commands and skills under agy's own folders stay out of the index", () => {
  const native = "/work/.agents/skills";
  const skills = [
    inFolder("mine", "Mine", "/home/user/.claude/skills/mine"),
    inFolder("theirs", "Theirs", `${native}/theirs`),
    skillOf({
      name: "cmd",
      description: "A command",
      folder: undefined,
      file: "/home/user/.claude/commands/cmd.md",
      root: "/home/user/.claude/commands",
      indexPath: undefined,
    }),
  ];
  const index = indexOf(skills, [native]);
  expect(index).toBeDefined();
  expect(index?.split("\n")).toEqual([HEADER, "- mine: Mine (/home/user/.claude/skills/mine/SKILL.md)"]);
  expect(indexOf([inFolder("theirs", "Theirs", `${native}/theirs`)], [native])).toBeUndefined();
});

test("a folder alias or name twin of a skill agy serves stays out", () => {
  const served = inFolder("shared", "Served", "/work/.agents/skills/shared");
  const alias = skillOf({
    name: "alias",
    description: "Alias",
    folder: "/work/.agents/skills/shared",
    file: "/work/.claude/skills/alias/SKILL.md",
    root: "/work/.claude/skills",
    indexPath: "/work/.claude/skills/alias/SKILL.md",
  });
  const twin = inFolder("shared", "Twin", "/work/.claude/skills/shared");
  expect(indexOf([alias, twin], [], [served])).toBeUndefined();
});

test("a skill is named by the path its folder gives it, never where its link lands, and left out with none", () => {
  const ownLink = skillOf({
    name: "toolkit",
    description: "Linked by a toolkit",
    folder: "/elsewhere/toolkit",
    file: "/elsewhere/toolkit/SKILL.md",
    root: "/home/user/.claude/skills",
    indexPath: "/home/user/.claude/skills/toolkit/SKILL.md",
  });
  const projectEscape = skillOf({
    name: "escape",
    description: "Linked out of the project",
    folder: "/elsewhere/escape",
    file: "/elsewhere/escape/SKILL.md",
    root: "/work/.claude/skills",
    indexPath: undefined,
  });
  expect(indexOf([ownLink, projectEscape])?.split("\n")).toEqual([
    HEADER,
    "- toolkit: Linked by a toolkit (/home/user/.claude/skills/toolkit/SKILL.md)",
  ]);
  expect(indexOf([projectEscape])).toBeUndefined();
});

test("the model flags decide the index, not who can type the skill", () => {
  const hidden = skillOf({
    name: "hidden",
    description: "Hidden helper",
    folder: "/s/hidden",
    file: "/s/hidden/SKILL.md",
    root: "/s",
    indexPath: "/s/hidden/SKILL.md",
    isUserInvocable: false,
  });
  const personOnly = skillOf({
    name: "manual",
    description: "Manual helper",
    folder: "/s/manual",
    file: "/s/manual/SKILL.md",
    root: "/s",
    indexPath: "/s/manual/SKILL.md",
    isModelInvocable: false,
  });
  expect(indexOf([hidden, personOnly])?.split("\n")).toEqual([
    HEADER,
    "- hidden: Hidden helper (/s/hidden/SKILL.md)",
  ]);
});

test("a description's whitespace folds to one line, and a summary taken from the body stays out", () => {
  const spaced = inFolder("audit", "Run an audit\nin  depth", "/s/audit");
  const fromBody = skillOf({
    name: "plain",
    description: "",
    fallbackDescription: "Deploy the site",
    folder: "/s/plain",
    file: "/s/plain/SKILL.md",
    root: "/s",
    indexPath: "/s/plain/SKILL.md",
  });
  const blank = inFolder("silent", "", "/s/silent");
  expect(indexOf([spaced, fromBody, blank])?.split("\n")).toEqual([
    HEADER,
    "- audit: Run an audit in depth (/s/audit/SKILL.md)",
    "- plain (/s/plain/SKILL.md)",
    "- silent (/s/silent/SKILL.md)",
  ]);
});

test("a line break in a skill's path cannot add a line to the index", () => {
  const broken = skillOf({
    name: "odd",
    description: "Odd path",
    folder: "/s/odd\nfolder",
    file: "/s/odd\nfolder/SKILL.md",
    root: "/s",
    indexPath: "/s/odd\nfolder/SKILL.md",
  });
  expect(indexOf([broken])?.split("\n")).toEqual([HEADER, "- odd: Odd path (/s/odd folder/SKILL.md)"]);
});

test("a long description is cut to one line and a large library ends with what was left out", () => {
  const total = 120;
  const maxListed = 100;
  const charBound = 12_000;
  const headerAndOmitted = 40;
  const many = Array.from({ length: total }, (_, at) =>
    inFolder(`skill-${at + 1}`, "word ".repeat(60), `/s/skill-${at + 1}`),
  );
  const index = indexOf(many);
  expect(index).toBeDefined();
  const lines = (index ?? "").split("\n");
  expect((index ?? "").length).toBeLessThanOrEqual(charBound + headerAndOmitted);
  const entries = lines.slice(1, -1);
  expect(entries.every((line) => line.startsWith("- skill-") && line.includes("... (/s/skill-"))).toBe(true);
  const listed = lines.length - 2;
  expect(lines.at(-1)).toBe(`(${total - listed} more skills omitted)`);
  expect(listed).toBeGreaterThanOrEqual(1);
  expect(listed).toBeLessThanOrEqual(maxListed);
});
