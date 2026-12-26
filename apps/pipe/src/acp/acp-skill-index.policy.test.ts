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

function inFolder(name: string, description: string, folder: string): LocalSkillItem {
  return {
    name,
    description,
    folder,
    file: `${folder}/SKILL.md`,
    root: folder.slice(0, folder.lastIndexOf("/")),
    indexPath: `${folder}/SKILL.md`,
    source: "user",
    hint: "",
    fallbackDescription: "",
    body: undefined,
    unaccountedFile: undefined,
    isUserInvocable: true,
    isModelInvocable: true,
  };
}

function indexOf(
  skills: readonly LocalSkillItem[],
  nativeRoots: readonly string[] = [],
  nativeSkills: readonly LocalSkillItem[] = [],
): string | undefined {
  return skillIndexOf({ skills, nativeRoots, nativeSkills });
}

test("native roots, folder aliases and name twins of a skill agy serves stay out", () => {
  const native = "/work/.agents/skills";
  const served = inFolder("shared", "Served", `${native}/shared`);
  const alias = { ...inFolder("alias", "Alias", "/work/.claude/skills/alias"), folder: served.folder };
  const twin = inFolder("shared", "Twin", "/work/.claude/skills/shared");
  const other = inFolder("native", "Native", `${native}/native`);
  expect(indexOf([alias, twin, other], [native], [served])).toBeUndefined();
});

test("the model sees one line per eligible skill, never menu summaries or extra lines from paths", () => {
  const hidden = {
    ...inFolder("audit", "Run an audit\nin  depth", "/elsewhere/audit"),
    indexPath: "/s/odd\nfolder/SKILL.md",
    isUserInvocable: false,
  };
  const manual = { ...inFolder("manual", "Manual helper", "/s/manual"), isModelInvocable: false };
  const plain = { ...inFolder("plain", "", "/s/plain"), fallbackDescription: "Deploy the site" };
  const command = { ...inFolder("cmd", "", "/s/cmd"), folder: undefined, indexPath: undefined };
  const blank = inFolder("silent", "", "/s/silent");
  expect(indexOf([hidden, manual, command, plain, blank])?.split("\n")).toEqual([
    HEADER,
    "- audit: Run an audit in depth (/s/odd folder/SKILL.md)",
    "- plain (/s/plain/SKILL.md)",
    "- silent (/s/silent/SKILL.md)",
  ]);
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
