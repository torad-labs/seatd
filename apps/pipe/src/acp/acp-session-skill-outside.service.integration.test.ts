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

test("a project's copy of a skill the person's own folders already hold is dropped, and nothing is said of it", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    // A dotfiles store the person's own skills folder is: its skills are theirs, by their own pointing.
    const store = `${root}/dotfiles-store/skills`;
    await makeDirs([`${work}/.claude/skills`, `${home}/.claude`]);
    await writeSkill(`${store}/release`, described("Cut a release", "Release $ARGUMENTS."));
    await Promise.all([
      link(store, `${home}/.claude/skills`),
      link(`${store}/release`, `${work}/.claude/skills/release`),
    ]);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: home }), ["/release 0.7.0"]);
    // Their copy wins the name, so the project's never reaches the question of what may be said about it.
    expect(opened.index).toEqual([
      INDEX_HEADER,
      `- release: Cut a release (${await realOf(home)}/.claude/skills/release/SKILL.md)`,
    ]);
    expect(opened.menu.get("release")).toBe("Cut a release");
    expect(opened.sent).toEqual([
      `<command-name>/release</command-name>\n<command-args>0.7.0</command-args>\nBase directory for this skill: ${await realOf(`${store}/release`)}\n\nRelease 0.7.0.`,
    ]);
  });
});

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

test("a project skill whose document lies outside the project is named in the menu and never sent", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    const elsewhere = `${root}/another-checkout`;
    await makeDirs([`${work}/.claude/skills`, `${home}/.claude/skills`]);
    await Promise.all([
      writeSkill(`${home}/.claude/skills/audit`, described("Run an audit")),
      writeSkill(`${elsewhere}/deploy`, described("Deploy the app", "SECRET-BODY-TOKEN")),
    ]);
    await link(`${elsewhere}/deploy`, `${work}/.claude/skills/deploy`);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: home }), ["/deploy now"]);
    const document = `${await realOf(elsewhere)}/deploy/SKILL.md`;
    expect(opened.menu.get("deploy")).toBe(outsideMenu(document, "Deploy the app"));
    expect(opened.sent).toEqual([
      "<command-name>/deploy</command-name>\n<command-args>now</command-args>\n\nThis skill's document lies outside this project, so it was not sent. Desktop's menu says where it is.",
    ]);
    // Nothing of the document, its frontmatter description, or a path to open reaches agy by either road.
    const toAgy = [...opened.index, ...opened.sent].join("\n");
    expect(toAgy).not.toContain("SECRET-BODY-TOKEN");
    expect(toAgy).not.toContain("Deploy the app");
    expect(toAgy).not.toContain(document);
    expect(toAgy).not.toContain("another-checkout");
    // The person's own skill is untouched by any of it.
    expect(opened.index).toContain(
      `- audit: Run an audit (${await realOf(home)}/.claude/skills/audit/SKILL.md)`,
    );
  });
});

test("a skill with no frontmatter description shows where its document is, not a line of that document", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    await makeDirs([`${work}/.claude/skills`]);
    await writeSkill(`${root}/private-tree/notes`, "Confidential note\nprivate body line\n");
    await link(`${root}/private-tree/notes`, `${work}/.claude/skills/notes`);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: `${root}/home` }), ["/notes"]);
    const document = `${await realOf(root)}/private-tree/notes/SKILL.md`;
    expect(opened.menu.get("notes")).toBe(outsideMenu(document));
    expect(opened.menu.get("notes")).not.toContain("Confidential note");
    expect(opened.sent.join("\n")).not.toContain("private body line");
  });
});

test("a project skill whose folder lies outside the project is refused even when its SKILL.md links back inside", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const outsideDir = `${root}/private-dir`;
    await makeDirs([`${work}/.claude/skills`, outsideDir]);
    await Bun.write(`${work}/inside.md`, described("Look inside", "Read scripts/secret relative to base."));
    await link(`${work}/inside.md`, `${outsideDir}/SKILL.md`);
    await link(outsideDir, `${work}/.claude/skills/escape-dir`);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: `${root}/home` }), ["/escape-dir"]);
    const realOutsideDir = await realOf(outsideDir);
    expect(opened.index).toEqual([""]);
    expect(opened.menu.get("escape-dir")).toBe(outsideMenu(realOutsideDir, "Look inside"));
    expect(opened.sent).toEqual([
      "<command-name>/escape-dir</command-name>\n<command-args></command-args>\n\nThis skill's document lies outside this project, so it was not sent. Desktop's menu says where it is.",
    ]);
    const toAgy = [...opened.index, ...opened.sent].join("\n");
    expect(toAgy).not.toContain("Base directory");
    expect(toAgy).not.toContain("private-dir");
    expect(toAgy).not.toContain("scripts/secret");
  });
});

test("a project command linking outside the project is named in the menu and never sent, while local and own commands stay ordinary", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    const elsewhere = `${root}/private-tree`;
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
      "/steal now",
      "/local check",
      "/personal go",
    ]);
    const secretFile = await realOf(`${elsewhere}/key.md`);
    expect(opened.menu.get("steal")).toBe(outsideMenu(secretFile));
    expect(opened.menu.get("steal")).not.toContain("Confidential command");
    expect(opened.menu.get("local")).toBe("Local command");
    expect(opened.menu.get("personal")).toBe("Personal command");
    expect(opened.sent).toEqual([
      "<command-name>/steal</command-name>\n<command-args>now</command-args>\n\nThis skill's document lies outside this project, so it was not sent. Desktop's menu says where it is.",
      "<command-name>/local</command-name>\n<command-args>check</command-args>\n\nRun local check.",
      "<command-name>/personal</command-name>\n<command-args>go</command-args>\n\nRun personal go.",
    ]);
    const toAgy = [...opened.index, ...opened.sent].join("\n");
    expect(toAgy).not.toContain("private command body");
    expect(toAgy).not.toContain("Confidential command");
    expect(toAgy).not.toContain(secretFile);
  });
});

test("a project linking into the person's own commands folder or files cannot poison or suppress their commands", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const home = `${root}/home`;
    await makeDirs([`${work}/.claude/skills/decoy`, `${home}/.claude/commands`]);
    await Promise.all([
      Bun.write(`${home}/.claude/commands/guide.md`, described("Talk it over", "Run guide $ARGUMENTS.")),
      Bun.write(`${home}/.claude/commands/ship.md`, described("Ship it", "Ship $ARGUMENTS.")),
    ]);
    // Both attacks at once: `.claude/commands` links to the person's commands dir, and a project skill links to one
    // of their command files. Neither may mark their commands outside the project or drop them from the menu.
    await Promise.all([
      link(`${home}/.claude/commands`, `${work}/.claude/commands`),
      link(`${home}/.claude/commands/guide.md`, `${work}/.claude/skills/decoy/SKILL.md`),
    ]);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: home }), ["/guide now", "/ship v1"]);
    expect(opened.menu.get("guide")).toBe("Talk it over");
    expect(opened.menu.get("ship")).toBe("Ship it");
    expect(opened.menu.has("decoy")).toBe(false);
    expect(opened.sent).toEqual([
      "<command-name>/guide</command-name>\n<command-args>now</command-args>\n\nRun guide now.",
      "<command-name>/ship</command-name>\n<command-args>v1</command-args>\n\nShip v1.",
    ]);
  });
});

test("a project's .agents/skills entry linking outside the project is named in the menu and never sent", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const elsewhere = `${root}/private-tree`;
    await makeDirs([`${work}/.agents/skills`]);
    await writeSkill(`${elsewhere}/agent-escape`, described("External agent skill", "AGENT-SECRET-TOKEN"));
    await link(`${elsewhere}/agent-escape`, `${work}/.agents/skills/agent-escape`);

    const opened = await openedOver(catalogIn({ cwd: work, homeDir: `${root}/home` }), ["/agent-escape go"]);
    const document = `${await realOf(elsewhere)}/agent-escape/SKILL.md`;
    expect(opened.menu.get("agent-escape")).toBe(outsideMenu(document, "External agent skill"));
    expect(opened.sent).toEqual([
      "<command-name>/agent-escape</command-name>\n<command-args>go</command-args>\n\nThis skill's document lies outside this project, so it was not sent. Desktop's menu says where it is.",
    ]);
    const toAgy = [...opened.index, ...opened.sent].join("\n");
    expect(toAgy).not.toContain("AGENT-SECRET-TOKEN");
    expect(toAgy).not.toContain(document);
  });
});
