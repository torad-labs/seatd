import { expect, test } from "bun:test";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import {
  byNameOf,
  catalogIn,
  INDEX_HEADER,
  inTempRoot,
  link,
  makeDirs,
  workIn,
  writeSkill,
} from "./_acp-skills-fixture.ts";
import { discoverClaudeSkills } from "./acp-skills.adapter.ts";

/*
 * Integration tests for skill discovery on real folder trees, ported from Splice's SkillCatalogTest and the
 * discovery half of its AcpSkillsTest: the person's skills win, then the nearest along the ancestor walk to the git
 * root (a `.git` file counts), home bounds the walk, the Desktop plugin manifest disables by any of its name keys,
 * linked documents and folders do not duplicate, and the 1000-entry folder cap that logs once. One file's bounded
 * read is in `acp-skill-scan.adapter.integration.test.ts`, and what a session is given over linked folders in
 * `acp-session-skills.service.integration.test.ts`.
 */

test("the person's skills win, then the nearest workspace's, and the gitfile stops ancestor discovery", async () => {
  await inTempRoot(async (root) => {
    const repo = `${root}/parent/repo`;
    const work = `${repo}/work`;
    const home = `${root}/home`;
    await makeDirs([work]);
    await Bun.write(`${repo}/.git`, "gitdir: elsewhere\n");
    await Promise.all([
      writeSkill(`${work}/.claude/skills/near`, "# Nearest Claude\n"),
      writeSkill(`${work}/.agents/skills/near`, "# Nearest agents\n"),
      writeSkill(`${repo}/.claude/skills/near`, "# Root Claude\n"),
      writeSkill(`${work}/.claude/skills/shared`, "# Project copy\n"),
      writeSkill(`${repo}/.agents/skills/root-agent`, "# Repository skill\n"),
      writeSkill(`${root}/parent/.agents/skills/too-far`, "# Outside repository\n"),
      writeSkill(`${home}/.claude/skills/shared`, "# Claude user skill\n"),
      writeSkill(`${home}/.agents/skills/home-agent`, "# Home agent skill\n"),
      writeSkill(`${home}/.agents/skills/shared`, "# Agents user skill\n"),
      Bun.write(`${repo}/.claude/commands/build.md`, "Build the app\n"),
      Bun.write(`${work}/.claude/commands/shared.md`, "Shadowed by a skill\n"),
    ]);

    const found = await catalogIn({ cwd: work, homeDir: home }).load();
    expect(found.skillNames).toEqual(["shared", "home-agent", "near", "root-agent"]);
    expect(found.commands.map((command) => command.name)).toEqual([
      "shared",
      "home-agent",
      "near",
      "root-agent",
      "build",
    ]);
    const menu = byNameOf(found);
    expect(menu.get("shared")?.description).toBe("Claude user skill");
    expect(menu.get("near")?.description).toBe("Nearest Claude");
    expect(found.commands.at(-1)?.body).toBe("Build the app\n");
    expect(found.commands.at(-1)?.folder).toBeUndefined();
    // Skills agy serves from the workspace `.agents/skills` walk, or shadowed by name there, stay off the index,
    // and so does a summary that came from a skill's body.
    const realHome = await realPathOf(home);
    expect(found.index?.split("\n")).toEqual([
      INDEX_HEADER,
      `- shared (${realHome}/.claude/skills/shared/SKILL.md)`,
      `- home-agent (${realHome}/.agents/skills/home-agent/SKILL.md)`,
    ]);
  });
});

test("only valid manifest entries disable plugin skills, by every identifier, even across reloads", async () => {
  await inTempRoot(async (root) => {
    const plugin = `${root}/plugin`;
    await Promise.all(
      ["by-id", "by-skill-id", "alias", "by-name", "visible", "unlisted"].map(async (name) =>
        writeSkill(`${plugin}/skills/${name}`, `# ${name}\n`),
      ),
    );
    const logs: string[] = [];
    const catalog = catalogIn({ cwd: await workIn(root), homeDir: `${root}/home`, pluginDir: plugin, logs });
    const all = ["alias", "by-id", "by-name", "by-skill-id", "unlisted", "visible"];
    expect((await catalog.load()).skillNames).toEqual(all);
    expect(logs).toEqual([]);

    await Bun.write(
      `${plugin}/manifest.json`,
      [
        '{"lastUpdated":0,"skills":[',
        '  {"id":"by-id","enabled":false},',
        '  {"skillId":"by-skill-id","name":"alias","enabled":false},',
        '  {"name":"by-name","enabled":false},',
        '  {"skillId":"visible","name":"A visible skill","enabled":true}',
        "]}",
      ].join("\n"),
    );
    const found = await catalog.load();
    expect(found.skillNames).toEqual(["unlisted", "visible"]);
    expect(found.commands.at(-1)?.body).toBe("# visible\n");
    expect(found.commands.at(-1)?.description).toBe("visible");
    expect(logs).toEqual([]);

    await Bun.write(
      `${plugin}/manifest.json`,
      '{"skills":[{"name":"visible","enabled":false},{"enabled":"invalid"}]}',
    );
    expect((await catalog.load()).skillNames).toEqual(all);
    expect(logs.some((line) => line.includes("malformed") && line.includes("manifest"))).toBe(true);
  });
});

test("linked skill documents have canonical paths and aliases and loops do not add copies", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const roots = `${work}/.claude/skills`;
    const target = `${root}/separate/playbook.md`;
    const folder = `${roots}/a-skill`;
    await makeDirs([folder, `${roots}/c-file-alias`, `${roots}/d-loop`]);
    await Bun.write(target, "---\n---\nRun the shared playbook.\n");
    await link(target, `${folder}/SKILL.md`);
    await link(folder, `${roots}/b-dir-alias`);
    await link(target, `${roots}/c-file-alias/SKILL.md`);
    await link("SKILL.md", `${roots}/d-loop/SKILL.md`);

    const found = await catalogIn({ cwd: work, homeDir: `${root}/home` }).load();
    expect(found.commands).toHaveLength(1);
    const [only] = found.commands;
    expect(only?.name).toBe("a-skill");
    // The project's entry leads to a document outside it, so the menu says where its document lies,
    // and neither body nor folder is carried: `acp-session-skill-outside.service.integration.test.ts` holds that.
    expect(only?.description).toBe(`Outside this project: ${await realPathOf(target)}`);
    expect(only?.body).toBeUndefined();
    expect(only?.folder).toBeUndefined();
    // The project's entry leads to a document outside the project, so the index does not name it.
    expect(found.index).toBeUndefined();
  });
});

test("a workspace without git stops before home and still uses user sources", async () => {
  await inTempRoot(async (root) => {
    const home = `${root}/home`;
    const project = `${home}/parent/work`;
    const config = `${root}/alternate-config`;
    const missing = await discoverClaudeSkills({
      cwd: project,
      configDir: undefined,
      homeDir: undefined,
      pluginDir: undefined,
    });
    expect(missing).toEqual({ commands: [], skillNames: [] });
    expect(missing.index).toBeUndefined();

    await makeDirs([project]);
    await Promise.all([
      writeSkill(`${project}/.agents/skills/work`, "# Workspace\n"),
      writeSkill(`${home}/parent/.claude/skills/parent`, "# Below home\n"),
      writeSkill(`${home}/.claude/skills/home-claude`, "# Not the selected config\n"),
      writeSkill(`${home}/.agents/skills/home-agent`, "# User agent\n"),
      writeSkill(`${config}/skills/configured`, "# Selected config\n"),
      writeSkill(`${root}/.claude/skills/outside-home`, "# Beyond home\n"),
    ]);
    const found = await catalogIn({ cwd: project, homeDir: home, configDir: config }).load();
    expect(found.skillNames).toEqual(["configured", "home-agent", "work", "parent"]);
    // Only the project's own `.agents/skills` is a folder agy itself searches.
    expect(found.index).toContain("- parent (");
    expect(found.index).not.toContain("- work");
  });
});

test("a capped root yields at most one thousand commands and logs once across reloads", async () => {
  await inTempRoot(async (root) => {
    const project = await workIn(root);
    const commandsDir = `${project}/.claude/commands`;
    await makeDirs([commandsDir]);
    await Promise.all(
      Array.from({ length: 1001 }, async (_, at) =>
        Bun.write(`${commandsDir}/command-${at}.md`, "Command body\n"),
      ),
    );
    const cap = 1000;
    const logs: string[] = [];
    const catalog = catalogIn({ cwd: project, homeDir: `${root}/home`, logs });
    expect((await catalog.load()).commands).toHaveLength(cap);
    expect((await catalog.load()).commands).toHaveLength(cap);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("capped at 1000 entries");
  });
});

test("commands, quoted metadata and linked skill names reach the menu with the original bodies", async () => {
  await inTempRoot(async (root) => {
    const configDir = `${root}/claude-home`;
    const project = `${root}/project`;
    const externalTarget = `${root}/external-skill`;
    await makeDirs([project, `${configDir}/skills`]);
    const body = "\n## Body\nDo the work.\n";
    const front = [
      "---",
      'name: "renamed"',
      "description: First line",
      "  second line",
      "  third line",
      'argument-hint: "\\"file\\" \\\\ output"',
      "---",
    ].join("\n");
    await Promise.all([
      writeSkill(`${configDir}/skills/user-only`, `${front}\n${body}`),
      writeSkill(
        externalTarget,
        "---\nname: linked-skill\ndescription: >-\n  Multiline folded\n  description\n---\nBody\n",
      ),
      Bun.write(`${configDir}/commands/eli.md`, "---\ndescription: Talk it over\n---\nBody\n"),
      writeSkill(
        `${project}/.agents/skills/repo-agent`,
        "---\r\ndescription: 'It''s ready'\r\n---\r\nLine one\r\nLine two\r\n",
      ),
      writeSkill(`${project}/.agents/skills/blank`, '---\ndescription: " "\n---\n\n  ### From the body  \n'),
      Bun.write(`${project}/.claude/commands/deploy.md`, "---\ndescription: Deploy app\n---\nBody\n"),
    ]);
    await link(externalTarget, `${configDir}/skills/linked-dir`);

    const found = await catalogIn({ cwd: project, homeDir: root, configDir }).load();
    const byName = byNameOf(found);
    expect(byName.get("renamed")?.description).toBe("First line second line third line");
    expect(byName.get("renamed")?.hint).toBe('"file" \\ output');
    expect(byName.get("renamed")?.body).toBe(body);
    expect(byName.get("linked-skill")?.description).toBe("Multiline folded description");
    expect(byName.get("repo-agent")?.description).toBe("It's ready");
    expect(byName.get("repo-agent")?.body).toBe("Line one\r\nLine two\r\n");
    expect(byName.get("blank")?.description).toBe("From the body");
    expect(byName.get("eli")?.description).toBe("Talk it over");
    expect(byName.get("deploy")?.description).toBe("Deploy app");
    expect(new Set(found.skillNames)).toEqual(new Set(["repo-agent", "linked-skill", "renamed", "blank"]));
    // A skill folder the person linked in is indexed where they put it, not where the link lands.
    expect(found.index).toContain(
      `- linked-skill: Multiline folded description (${await realPathOf(configDir)}/skills/linked-dir/SKILL.md)`,
    );
    expect(found.index).not.toContain("external-skill");
  });
});
