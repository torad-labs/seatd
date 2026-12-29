import { expect, test } from "bun:test";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import {
  byNameOf,
  catalogIn,
  inTempRoot,
  link,
  makeDirs,
  workIn,
  writeSkill,
} from "./_acp-skills-fixture.ts";
import { createSkillCatalog } from "./acp-skills.adapter.ts";

/*
 * Integration tests for one skill file's bounded read on a real folder tree, from Splice's SkillCatalogTest: the
 * 1 MiB body bound cuts on a character boundary and says so, and a skill survives frontmatter that closes late or
 * never, since the one read always yields a document. Discovery across folders is in
 * `acp-skills.adapter.integration.test.ts`.
 */

test("a scan respects UTF-8 byte and frontmatter limits without losing wide or unclosed documents", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const front = "---\ndescription: Large document\n---\n";
    const bodyBound = 1_048_576;
    const owlPrefixBytes = 2;
    const prefix = "a".repeat(bodyBound - owlPrefixBytes - front.length);
    const folder = `${work}/.agents/skills/large`;
    const longLine = 20_000;
    const fillerLines = 2000;
    const unclosed = `---\nname: lost\n${"filler line\n".repeat(fillerLines)}# Keep going\n`;
    await Promise.all([
      writeSkill(folder, `${front}${prefix}🦉 not retained`),
      writeSkill(
        `${work}/.claude/skills/wide-folder`,
        `---\nname: wide\ndescription: ${"x".repeat(longLine)}\n---\nBody of wide.\n`,
      ),
      writeSkill(`${work}/.claude/skills/never-closes`, unclosed),
    ]);
    const found = await catalogIn({ cwd: work, homeDir: `${root}/home` }).load();
    const byName = byNameOf(found);
    expect(found.skillNames).toEqual(["never-closes", "wide", "large"]);
    expect(found.commands.map((command) => command.name)).toEqual([...found.skillNames]);
    expect(byName.get("wide")?.body).toBe("Body of wide.\n");
    expect(byName.get("never-closes")?.body).toBe(unclosed);
    const file = await realPathOf(`${folder}/SKILL.md`);
    expect(byName.get("large")?.description).toBe("Large document");
    expect(byName.get("large")?.body).toBe(
      `${prefix}\n\n[truncated: this is only the start of SKILL.md; read the full file at ${file}]`,
    );
  });
});

test("total body cap budgets skills deterministically in root/entry order and logs once when truncating", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const bodyChars = 40;
    const bodyText = "x".repeat(bodyChars);
    await Promise.all([
      writeSkill(`${work}/.claude/skills/alpha`, `${bodyText}\n`),
      writeSkill(`${work}/.claude/skills/beta`, `${bodyText}\n`),
      writeSkill(`${work}/.claude/skills/gamma`, `${bodyText}\n`),
    ]);
    const logs: string[] = [];
    const capBytes = 82;
    const catalog = createSkillCatalog({
      cwd: work,
      configDir: undefined,
      homeDir: `${root}/home`,
      pluginDir: undefined,
      maxTotalBodyBytes: capBytes,
      log: (line: string): void => {
        logs.push(line);
      },
    });
    const first = await catalog.load();
    const second = await catalog.load();
    expect(first.skillNames).toEqual(["alpha", "beta"]);
    expect(second.skillNames).toEqual(["alpha", "beta"]);
    expect(logs.filter((line) => line.includes("total body cap"))).toHaveLength(1);
  });
});

test("skills agy serves are charged to the body cap once, so a link to one of them stays off the index", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const native = `${work}/.agents/skills`;
    const bodyChars = 40;
    const bodyText = "x".repeat(bodyChars);
    await Promise.all([
      writeSkill(`${native}/one`, `${bodyText}\n`),
      writeSkill(`${native}/two`, `${bodyText}\n`),
      makeDirs([`${work}/.claude/skills`]),
    ]);
    await link(`${native}/two`, `${work}/.claude/skills/alias`);
    const logs: string[] = [];
    const capBytes = 130;
    const found = await createSkillCatalog({
      cwd: work,
      configDir: undefined,
      homeDir: `${root}/home`,
      pluginDir: undefined,
      maxTotalBodyBytes: capBytes,
      log: (line: string): void => {
        logs.push(line);
      },
    }).load();
    expect(found.skillNames).toContain("alias");
    expect(found.index).toBeUndefined();
    expect(logs).toEqual([]);
  });
});

test("transient manifest read error retries once instead of re-enabling disabled skills, and persistent error keeps prior disabled set", async () => {
  await inTempRoot(async (root) => {
    const work = await workIn(root);
    const plugin = `${root}/plugin`;
    await Promise.all([
      writeSkill(`${plugin}/skills/hidden`, "# Hidden\n"),
      writeSkill(`${plugin}/skills/shown`, "# Shown\n"),
    ]);
    const manifestBytes = new TextEncoder().encode(
      JSON.stringify({ skills: [{ name: "hidden", enabled: false }] }),
    );
    await Bun.write(`${plugin}/manifest.json`, manifestBytes);

    let attempt = 0;
    const logs: string[] = [];
    const catalog = createSkillCatalog({
      cwd: work,
      configDir: undefined,
      homeDir: `${root}/home`,
      pluginDir: plugin,
      log: (line: string): void => {
        logs.push(line);
      },
      readManifestBytes: (): Promise<Uint8Array> => {
        attempt += 1;
        if (attempt === 1) {
          const busy = Object.assign(new Error("resource busy"), { code: "EBUSY" });
          return Promise.reject(busy);
        }
        if (attempt === 2) {
          return Promise.resolve(manifestBytes);
        }
        const ioError = Object.assign(new Error("i/o error"), { code: "EIO" });
        return Promise.reject(ioError);
      },
    });

    const first = await catalog.load();
    expect(first.skillNames).toEqual(["shown"]);
    expect(logs).toEqual([]);

    const afterIoFailure = await catalog.load();
    expect(afterIoFailure.skillNames).toEqual(["shown"]);
    expect(logs.some((line) => line.includes("could not read Desktop skills manifest"))).toBe(true);
    expect(logs.some((line) => line.includes("malformed"))).toBe(false);
  });
});
