import type { SkillCatalog } from "./acp-skills.adapter.ts";
import { createSkillCatalog } from "./acp-skills.adapter.ts";
import type { AgyCommand, DiscoveredSkills } from "./acp-skills.types.ts";

/*
 * The temp-tree fixture of the skill catalog integration tests: each test makes its own folder (the suite runs
 * concurrently), writes skills and links into it, and opens a catalog rooted there.
 */

const INDEX_HEADER =
  "Local skills available (read the SKILL.md at the path when a task matches; do not load them otherwise):";

async function inTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = `/tmp/seatd-acp-skills-${crypto.randomUUID()}`;
  try {
    await run(root);
  } finally {
    await Bun.$`rm -rf ${root}`.quiet();
  }
}

async function writeSkill(dir: string, text: string): Promise<void> {
  await Bun.write(`${dir}/SKILL.md`, text);
}

async function makeDirs(dirs: readonly string[]): Promise<void> {
  await Promise.all(dirs.map(async (dir) => Bun.$`mkdir -p ${dir}`.quiet()));
}

async function link(target: string, at: string): Promise<void> {
  await Bun.$`ln -s ${target} ${at}`.quiet();
}

/** A `repo/work` tree under `root` whose `repo` is a git root, as most catalog cases start from. */
async function workIn(root: string): Promise<string> {
  const work = `${root}/repo/work`;
  await makeDirs([work, `${root}/repo/.git`]);
  return work;
}

/** A catalog over the fixture tree; Claude's config folder defaults to the home's `.claude`, as the bridge derives it. */
function catalogIn(options: {
  readonly cwd: string;
  readonly homeDir: string;
  readonly configDir?: string | undefined;
  readonly pluginDir?: string | undefined;
  readonly logs?: string[] | undefined;
}): SkillCatalog {
  return createSkillCatalog({
    cwd: options.cwd,
    homeDir: options.homeDir,
    configDir: options.configDir ?? `${options.homeDir}/.claude`,
    pluginDir: options.pluginDir,
    log: (line: string): void => {
      options.logs?.push(line);
    },
  });
}

function byNameOf(found: DiscoveredSkills): ReadonlyMap<string, AgyCommand> {
  return new Map(found.commands.map((command) => [command.name, command]));
}

export { byNameOf, catalogIn, INDEX_HEADER, inTempRoot, link, makeDirs, workIn, writeSkill };
