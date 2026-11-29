import type { LocalSkillItem } from "./acp-skills.types.ts";

/*
 * The bounded skill index a new `agy` session gets through `_meta.antigravity.systemPrompt.append`, as Splice's
 * Kotlin `SkillIndex` builds it: the name, the one-line description its frontmatter gives and the SKILL.md path of
 * each local skill `agy` does not discover by itself. A summary taken from a skill's body stays in the local menu,
 * so no line of a body goes to `agy` before the skill is read. The path is the one the skill's folder lets the
 * index name it by (`skillTrustOf`): where it was declared, for any skill in the person's own folders or a
 * project's whose real folder and file both lie inside the project, and none otherwise. Skills `agy` serves stay out: one found in an
 * `.agents/skills` folder of the workspace walk (whatever its entry links to), and one sharing such a skill's
 * folder or name.
 */

const INDEX_HEADER =
  "Local skills available (read the SKILL.md at the path when a task matches; do not load them otherwise):";
const ELLIPSIS = "...";
// The index rides in every request's system prompt; a hundred entries lists a typical library whole.
const MAX_INDEXED = 100;
// About 3k tokens at most, so a large skill library never crowds agy's context.
const MAX_INDEX_CHARS = 12_000;
// One line per skill is enough for agy to tell when to read its SKILL.md.
const MAX_SUMMARY = 160;
// Java's \s is these six characters only.
const WHITESPACE_RUN = /[\t\n\v\f\r ]+/gu;

/** Whether `agy` already serves this skill: found in one of its folders, or a folder alias or name twin of one. */
function isAgyServed(
  skill: LocalSkillItem,
  nativeRoots: ReadonlySet<string>,
  native: readonly LocalSkillItem[],
): boolean {
  if (nativeRoots.has(skill.root)) {
    return true;
  }
  return native.some((own) => own.folder === skill.folder || own.name === skill.name);
}

function indexLineOf(skill: LocalSkillItem, indexPath: string): string {
  const summary = skill.description.replace(WHITESPACE_RUN, " ").trim();
  let short = summary;
  if (summary.length > MAX_SUMMARY) {
    short = summary.slice(0, MAX_SUMMARY - ELLIPSIS.length) + ELLIPSIS;
  }
  let about = "";
  if (short.length > 0) {
    about = `: ${short}`;
  }
  // A path carries no line break of its own, or it would add a line to the system prompt the index rides in.
  const path = indexPath.replace(WHITESPACE_RUN, " ");
  return `- ${skill.name}${about} (${path})`;
}

/**
 * The index text for the discovered skills the model may choose that `agy` does not serve itself and whose folder
 * lets the index name them, or `undefined` when none qualify. A `disable-model-invocation: true` skill stays out;
 * a `user-invocable: false` one stays in.
 */
function skillIndexOf(options: {
  readonly skills: readonly LocalSkillItem[];
  readonly nativeRoots: readonly string[];
  readonly nativeSkills: readonly LocalSkillItem[];
}): string | undefined {
  const nativeRoots = new Set(options.nativeRoots);
  const entries: string[] = [];
  for (const skill of options.skills) {
    const { indexPath } = skill;
    if (
      indexPath !== undefined &&
      skill.isModelInvocable &&
      !isAgyServed(skill, nativeRoots, options.nativeSkills)
    ) {
      entries.push(indexLineOf(skill, indexPath));
    }
  }
  if (entries.length === 0) {
    return undefined;
  }
  const lines: string[] = [INDEX_HEADER];
  let chars = INDEX_HEADER.length;
  for (const entry of entries) {
    if (lines.length > MAX_INDEXED || chars + entry.length + 1 > MAX_INDEX_CHARS) {
      break;
    }
    lines.push(entry);
    chars += entry.length + 1;
  }
  const omitted = entries.length - (lines.length - 1);
  if (omitted > 0) {
    lines.push(`(${omitted} more skills omitted)`);
  }
  return lines.join("\n");
}

export { skillIndexOf };
