import { expect, test } from "bun:test";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { byNameOf, catalogIn, inTempRoot, workIn, writeSkill } from "./_acp-skills-fixture.ts";

/*
 * Integration tests for one skill file's bounded read on a real folder tree, from Splice's SkillCatalogTest: the
 * 1 MiB body bound cuts on a character boundary and says so, and a skill survives frontmatter that closes late or
 * never, since the one read always yields a document. Discovery across folders is in
 * `acp-skills.adapter.integration.test.ts`.
 */

test("a body is truncated without breaking a UTF-8 character at the byte limit", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const front = "---\ndescription: Large document\n---\n";
    const bodyBound = 1_048_576;
    const owlPrefixBytes = 2;
    const prefix = "a".repeat(bodyBound - owlPrefixBytes - front.length);
    const folder = `${work}/.agents/skills/large`;
    await writeSkill(folder, `${front}${prefix}🦉 not retained`);
    const found = await catalogIn({ cwd: work, homeDir: `${root}/home` }).load();
    expect(found.commands).toHaveLength(1);
    const file = await realPathOf(`${folder}/SKILL.md`);
    expect(found.commands[0]?.description).toBe("Large document");
    expect(found.commands[0]?.body).toBe(
      `${prefix}\n\n[truncated: SKILL.md exceeds 1 MiB; read the full file at ${file}]`,
    );
  });
});

test("frontmatter that closes late still parses, and frontmatter that never closes leaves the folder's skill", async () => {
  await inTempRoot(async (root) => {
    const project = await workIn(root);
    const longLine = 20_000;
    const fillerLines = 2000;
    await Promise.all([
      writeSkill(
        `${project}/.claude/skills/wide-folder`,
        `---\nname: wide\ndescription: ${"x".repeat(longLine)}\n---\nBody of wide.\n`,
      ),
      writeSkill(
        `${project}/.claude/skills/never-closes`,
        `---\nname: lost\n${"filler line\n".repeat(fillerLines)}# Keep going\n`,
      ),
    ]);
    const found = await catalogIn({ cwd: project, homeDir: `${root}/home` }).load();
    const byName = byNameOf(found);
    expect(found.skillNames).toEqual(["never-closes", "wide"]);
    expect(byName.get("wide")?.body).toBe("Body of wide.\n");
    expect(byName.get("never-closes")?.body).toContain("# Keep going\n");
  });
});
