import { expect, test } from "bun:test";
import { described, openedOver, realOf } from "./_acp-skill-index-scene.ts";
import {
  catalogIn,
  INDEX_HEADER,
  inTempRoot,
  link,
  makeDirs,
  workIn,
  writeSkill,
} from "./_acp-skills-fixture.ts";
import {
  blocksOfPrompt,
  callsOf,
  createSkillsAgy,
  finishSkills,
  helloWithAppend,
  initializeSkills,
  promptCallsOf,
  RESUME_ARGV,
  startSkillsWorld,
  userLine,
  userTurnIn,
} from "./_acp-skills-scene.ts";

/*
 * What a session over the person's own skill folders is given, from Splice's DesktopSkillIndexTest and the roster
 * case of its DesktopSkillsTest: the catalog reads folders and links each test writes, and a scripted `agy` shows
 * what reached it. A skill in one of the person's folders is indexed whatever it links to, by the path where they
 * put it; the person's copy of a name wins over a project's; and a session `agy` announces no roster in expands a
 * typed skill once `agy` has answered. The project boundary is in
 * `acp-session-skill-boundary.service.integration.test.ts`.
 */

test("a skill linked into one of the person's own folders is indexed by the path where they put it", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    const plugin = `${root}/plugin`;
    const toolkit = `${root}/toolkit-install`;
    await makeDirs([`${home}/.claude/skills/leaf`, `${home}/.agents/skills`, `${plugin}/skills`]);
    await Promise.all([
      writeSkill(`${home}/.claude/skills/plain`, "# Local menu summary\nPrivate instructions\n"),
      writeSkill(`${toolkit}/stand-up`, described("Daily stand-up")),
      writeSkill(`${toolkit}/leaf`, described("Leaf from a toolkit")),
      writeSkill(`${toolkit}/shared-agent`, described("Linked under agents")),
      writeSkill(`${toolkit}/desk`, described("Linked in the plugin")),
    ]);
    await Promise.all([
      link(`${toolkit}/stand-up`, `${home}/.claude/skills/stand-up`),
      link(`${toolkit}/leaf/SKILL.md`, `${home}/.claude/skills/leaf/SKILL.md`),
      link(`${toolkit}/shared-agent`, `${home}/.agents/skills/shared-agent`),
      link(`${toolkit}/desk`, `${plugin}/skills/desk`),
    ]);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: home, pluginDir: plugin }));
    const put = await realOf(home);
    // Neither a link's target nor a line of a skill's body is named: only where the person put each skill.
    expect(opened.index).toEqual([
      INDEX_HEADER,
      `- leaf: Leaf from a toolkit (${put}/.claude/skills/leaf/SKILL.md)`,
      `- plain (${put}/.claude/skills/plain/SKILL.md)`,
      `- stand-up: Daily stand-up (${put}/.claude/skills/stand-up/SKILL.md)`,
      `- shared-agent: Linked under agents (${put}/.agents/skills/shared-agent/SKILL.md)`,
      `- desk: Linked in the plugin (${await realOf(plugin)}/skills/desk/SKILL.md)`,
    ]);
    expect(opened.menu.get("plain")).toBe("Local menu summary");
  });
});

test("a skills folder that is itself a link, as a dotfile manager leaves it, is indexed under the person's path", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    await makeDirs([`${home}/.claude`]);
    await writeSkill(`${root}/dotfiles-store/skills/audit`, described("Run an audit"));
    await link(`${root}/dotfiles-store/skills`, `${home}/.claude/skills`);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: home }));
    expect(opened.index).toEqual([
      INDEX_HEADER,
      `- audit: Run an audit (${await realOf(home)}/.claude/skills/audit/SKILL.md)`,
    ]);
  });
});

test("a toolkit skill linked into both a project and the person's folder is indexed once, by the person's path", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    const installed = `${root}/toolkit-install/stand-up`;
    await makeDirs([`${work}/.claude/skills`, `${home}/.claude/skills`]);
    await writeSkill(installed, described("Daily stand-up"));
    await Promise.all([
      link(installed, `${work}/.claude/skills/stand-up`),
      link(installed, `${work}/.claude/skills/alias`),
      link(installed, `${home}/.claude/skills/stand-up`),
    ]);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: home }));
    expect(opened.index).toEqual([
      INDEX_HEADER,
      `- stand-up: Daily stand-up (${await realOf(home)}/.claude/skills/stand-up/SKILL.md)`,
    ]);
    expect([...opened.menu.keys()]).toEqual(["stand-up"]);
  });
});

test("when the person and a project both have a skill of a name, the person's copy is offered and indexed", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    await Promise.all([
      writeSkill(`${work}/.claude/skills/shared`, described("Project version")),
      writeSkill(`${home}/.claude/skills/shared`, described("User version")),
    ]);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: home }));
    expect(opened.index).toEqual([
      INDEX_HEADER,
      `- shared: User version (${await realOf(home)}/.claude/skills/shared/SKILL.md)`,
    ]);
    expect(opened.menu.get("shared")).toBe("User version");
  });
});

test("a resumed session whose agy announces no roster expands a typed skill from the first turn, until agy names it", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    await writeSkill(`${home}/.claude/skills/audit`, described("Run an audit", "Audit $ARGUMENTS."));
    const catalog = catalogIn({ cwd: work, homeDir: home });
    // `agy` says nothing of its commands until its second prompt, where it claims `/audit` as its own.
    const agy = createSkillsAgy({
      hello: helloWithAppend(true),
      rostersOnPrompts: [undefined, [{ name: "audit", description: "agy's own audit" }]],
    });
    const world = startSkillsWorld({ agy, argv: RESUME_ARGV, discoverSkills: () => catalog.load() });
    await initializeSkills(world);
    await userTurnIn(world, userLine("u-1", "/audit one"));
    await userTurnIn(world, userLine("u-2", "/audit two"));
    await userTurnIn(world, userLine("u-3", "/audit three"));
    await finishSkills(world);

    expect(callsOf(agy, "session/resume")).toHaveLength(1);
    const folder = await realOf(`${home}/.claude/skills/audit`);
    const expandedOne = `<command-name>/audit</command-name>\n<command-args>one</command-args>\nBase directory for this skill: ${folder}\n\nAudit one.`;
    const expandedTwo = `<command-name>/audit</command-name>\n<command-args>two</command-args>\nBase directory for this skill: ${folder}\n\nAudit two.`;
    expect(promptCallsOf(agy).map(blocksOfPrompt)).toEqual([
      [{ type: "text", text: expandedOne }],
      [{ type: "text", text: expandedTwo }],
      [{ type: "text", text: "/audit three" }],
    ]);
  });
});
