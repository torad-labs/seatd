import { expect, test } from "bun:test";
import { described, openedOver, outsideMenu, realOf } from "./_acp-skill-index-scene.ts";
import {
  catalogIn,
  INDEX_HEADER,
  inTempRoot,
  link,
  makeDirs,
  workIn,
  writeSkill,
} from "./_acp-skills-fixture.ts";

/*
 * What a project's skill or command sends when its document or folder is not in the project, the decision of
 * November 27: the person keeps every entry in Desktop's menu, and the one thing they cannot see for themselves —
 * where the link lands — is said where they decide. The document and base directory are not sent, and `agy` is
 * told only that it was not, never where it is, since naming it would aim the model's own read at the target the
 * index refuses to name. A skill installed where the person's own folders point at is already one of theirs and is
 * reached by none of this. The boundary that keeps a project's link out of the index is in
 * `acp-session-skill-boundary.service.integration.test.ts`.
 */

test("a project whose every skill is a relative link to a folder of its own keeps them all, indexed and sent", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    // The one shape this machine actually holds: a repository that keeps its skills in a folder of its own and
    // links each name into `.claude/skills` relatively (322 of 1100 project skill entries here are these links,
    // and none of the 1100 resolves outside its own checkout). The refusal must not reach a single one of them.
    await makeDirs([`${work}/.claude/skills`]);
    await Promise.all([
      writeSkill(`${work}/resources/skills/audit`, described("Run an audit", "Audit $ARGUMENTS.")),
      writeSkill(`${work}/resources/skills/release`, described("Cut a release")),
    ]);
    await Promise.all([
      link("../../resources/skills/audit", `${work}/.claude/skills/audit`),
      link("../../resources/skills/release", `${work}/.claude/skills/release`),
    ]);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: `${root}/home` }), ["/audit books"]);
    const declared = `${await realOf(work)}/.claude/skills`;
    expect(opened.index).toEqual([
      INDEX_HEADER,
      `- audit: Run an audit (${declared}/audit/SKILL.md)`,
      `- release: Cut a release (${declared}/release/SKILL.md)`,
    ]);
    expect(opened.menu.get("audit")).toBe("Run an audit");
    // The body goes in full, with the real folder as the base directory, so the install works as it does today.
    expect(opened.sent).toEqual([
      `<command-name>/audit</command-name>\n<command-args>books</command-args>\nBase directory for this skill: ${await realOf(`${work}/resources/skills/audit`)}\n\nAudit books.`,
    ]);
  });
});

test("an external skills root and agent aliases disclose their targets only in the menu", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    const elsewhere = `${root}/another-checkout`;
    const skills = `${work}/.claude/skills`;
    const agents = `${work}/.agents/skills`;
    const privateTree = `${root}/private-tree`;
    await makeDirs([`${work}/.claude`, privateTree, agents]);
    await link(privateTree, skills);
    await Promise.all([
      writeSkill(`${home}/.claude/skills/audit`, described("Run an audit")),
      writeSkill(`${privateTree}/target`, described("External root description")),
      writeSkill(`${elsewhere}/deploy`, described("Deploy the app", "SECRET-BODY-TOKEN")),
      writeSkill(`${elsewhere}/notes`, "Confidential note\nprivate body line\n"),
      writeSkill(`${elsewhere}/agent-escape`, described("External agent skill", "AGENT-SECRET-TOKEN")),
    ]);
    await Promise.all([
      link(`${elsewhere}/deploy`, `${skills}/deploy`),
      link(`${elsewhere}/notes`, `${skills}/notes`),
      link(`${elsewhere}/agent-escape`, `${agents}/agent-escape`),
    ]);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: home }), [
      "/target",
      "/deploy now",
      "/notes",
      "/agent-escape go",
    ]);
    const base = await realOf(elsewhere);
    expect(opened.menu.get("target")).toBe(
      outsideMenu(`${await realOf(root)}/private-tree/target/SKILL.md`, "External root description"),
    );
    expect(opened.menu.get("deploy")).toBe(outsideMenu(`${base}/deploy/SKILL.md`, "Deploy the app"));
    expect(opened.menu.get("notes")).toBe(outsideMenu(`${base}/notes/SKILL.md`));
    expect(opened.menu.get("agent-escape")).toBe(
      outsideMenu(`${base}/agent-escape/SKILL.md`, "External agent skill"),
    );
    // Exact frames: neither the path, metadata nor body may sneak into the model's input.
    const refusal =
      "This skill's document lies outside this project, so it was not sent. Desktop's menu says where it is.";
    expect(opened.sent).toEqual([
      `<command-name>/target</command-name>\n<command-args></command-args>\n\n${refusal}`,
      `<command-name>/deploy</command-name>\n<command-args>now</command-args>\n\n${refusal}`,
      `<command-name>/notes</command-name>\n<command-args></command-args>\n\n${refusal}`,
      `<command-name>/agent-escape</command-name>\n<command-args>go</command-args>\n\n${refusal}`,
    ]);
    expect(opened.index).toEqual([
      INDEX_HEADER,
      `- audit: Run an audit (${await realOf(home)}/.claude/skills/audit/SKILL.md)`,
    ]);
  });
});

test("external command files and external skill folders with internal documents are both refused alongside safe commands", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    const outsideDir = `${root}/private-dir`;
    await makeDirs([`${work}/.claude/skills`, outsideDir]);
    await Bun.write(`${work}/inside.md`, described("Look inside", "Read scripts/secret relative to base."));
    await link(`${work}/inside.md`, `${outsideDir}/SKILL.md`);
    await link(outsideDir, `${work}/.claude/skills/escape-dir`);

    const elsewhere = `${root}/repo-private`;
    await makeDirs([`${work}/.claude/commands`, `${work}/docs`, `${home}/.claude/commands`, elsewhere]);
    await Promise.all([
      Bun.write(`${elsewhere}/key.md`, "Confidential command\nprivate command body\n"),
      Bun.write(`${work}/docs/local.md`, described("Local command", "Run local $ARGUMENTS.")),
      Bun.write(`${elsewhere}/personal.md`, described("Personal command", "Run personal $ARGUMENTS.")),
    ]);
    await Promise.all([
      link(`${elsewhere}/key.md`, `${work}/.claude/commands/steal.md`),
      link(`${work}/docs/local.md`, `${work}/.claude/commands/local.md`),
      link(`${elsewhere}/personal.md`, `${home}/.claude/commands/personal.md`),
    ]);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: home }), [
      "/escape-dir",
      "/steal now",
      "/local check",
      "/personal go",
    ]);
    const realOutsideDir = await realOf(outsideDir);
    expect(opened.index).toEqual([""]);
    expect(opened.menu.get("escape-dir")).toBe(outsideMenu(realOutsideDir, "Look inside"));
    const secretFile = await realOf(`${elsewhere}/key.md`);
    expect(opened.menu.get("steal")).toBe(outsideMenu(secretFile));
    expect(opened.menu.get("steal")).not.toContain("Confidential command");
    expect(opened.menu.get("local")).toBe("Local command");
    expect(opened.menu.get("personal")).toBe("Personal command");
    expect(opened.sent).toEqual([
      "<command-name>/escape-dir</command-name>\n<command-args></command-args>\n\nThis skill's document lies outside this project, so it was not sent. Desktop's menu says where it is.",
      "<command-name>/steal</command-name>\n<command-args>now</command-args>\n\nThis skill's document lies outside this project, so it was not sent. Desktop's menu says where it is.",
      "<command-name>/local</command-name>\n<command-args>check</command-args>\n\nRun local check.",
      "<command-name>/personal</command-name>\n<command-args>go</command-args>\n\nRun personal go.",
    ]);
    const toAgy = [...opened.index, ...opened.sent].join("\n");
    expect(toAgy).not.toContain("Base directory");
    expect(toAgy).not.toContain("private-dir");
    expect(toAgy).not.toContain("scripts/secret");
    expect(toAgy).not.toContain("private command body");
    expect(toAgy).not.toContain("Confidential command");
    expect(toAgy).not.toContain(secretFile);
  });
});

test("project aliases and decoys cannot shadow personal skills or commands", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    const store = `${root}/dotfiles-store/skills`;
    await makeDirs([`${work}/.claude/skills/decoy`, `${home}/.claude/commands`]);
    await Promise.all([
      writeSkill(`${store}/release`, described("Cut a release", "Release $ARGUMENTS.")),
      Bun.write(`${home}/.claude/commands/guide.md`, described("Talk it over", "Run guide $ARGUMENTS.")),
      Bun.write(`${home}/.claude/commands/ship.md`, described("Ship it", "Ship $ARGUMENTS.")),
    ]);
    // Both attacks at once: `.claude/commands` links to the person's commands dir, and a project skill links to one
    // of their command files. Neither may mark their commands outside the project or drop them from the menu.
    await Promise.all([
      link(store, `${home}/.claude/skills`),
      link(`${store}/release`, `${work}/.claude/skills/release`),
      link(`${home}/.claude/commands`, `${work}/.claude/commands`),
      link(`${home}/.claude/commands/guide.md`, `${work}/.claude/skills/decoy/SKILL.md`),
    ]);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: home }), [
      "/release 0.7.0",
      "/guide now",
      "/ship v1",
    ]);
    expect(opened.index).toEqual([
      INDEX_HEADER,
      `- release: Cut a release (${await realOf(home)}/.claude/skills/release/SKILL.md)`,
    ]);
    expect(opened.menu.get("release")).toBe("Cut a release");
    expect(opened.menu.get("guide")).toBe("Talk it over");
    expect(opened.menu.get("ship")).toBe("Ship it");
    expect(opened.menu.has("decoy")).toBe(false);
    expect(opened.sent).toEqual([
      `<command-name>/release</command-name>\n<command-args>0.7.0</command-args>\nBase directory for this skill: ${await realOf(`${store}/release`)}\n\nRelease 0.7.0.`,
      "<command-name>/guide</command-name>\n<command-args>now</command-args>\n\nRun guide now.",
      "<command-name>/ship</command-name>\n<command-args>v1</command-args>\n\nShip v1.",
    ]);
  });
});
