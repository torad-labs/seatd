import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { RUNNING_BUN_ENV, runToEnd, withTree } from "./_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";
import { bumpVersion, disagreements, readVersions, VERSION_PLACES } from "./version-places.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/*
 * One version, in every place a release needs it. The tree's places must agree, so a miss shows in the check and CI
 * rather than first at the release workflow's tag check; a bump writes every place and nothing else; and a version is
 * never named twice, so one version always names one build.
 */

const CHECKOUT = Bun.fileURLToPath(new URL("..", import.meta.url));

/** This checkout's copy of every file that carries the version, by its path in the tree. */
async function versionFiles(): Promise<Record<string, string>> {
  const paths = [...new Set(VERSION_PLACES.map((place) => place.path))];
  const texts = await Promise.all(paths.map((path) => Bun.file(`${CHECKOUT}${path}`).text()));
  return Object.fromEntries(paths.map((path, index) => [path, texts[index] ?? ""]));
}

function versionsOf(readings: Awaited<ReturnType<typeof readVersions>>): readonly (string | undefined)[] {
  return readings.map((reading) => reading.version);
}

describe("the tree's version", () => {
  test("every place names apps/cli/package.json's version, and the check script says so", async () => {
    const readings = await readVersions(CHECKOUT);
    expect(disagreements(readings)).toEqual([]);
    const checked = await runToEnd(["bun", "scripts/bump-version.ts", "--check"], {
      cwd: CHECKOUT,
      env: RUNNING_BUN_ENV,
    });
    expect(checked).toMatchObject({ exit: 0, stdout: `every place names ${readings[0]?.version}\n` });
  });
});

describe("bumping", () => {
  test("writes the new version into every place and changes nothing else in those files", async () => {
    const files = await versionFiles();
    await withTree(files, async (tree) => {
      const before = await readVersions(tree);
      const current = before[0]?.version ?? "";
      expect(await bumpVersion(tree, "41.0.0")).toEqual([]);
      const after = await readVersions(tree);
      expect(versionsOf(after)).toEqual(VERSION_PLACES.map(() => "41.0.0"));
      expect(disagreements(after)).toEqual([]);
      for (const [path, text] of Object.entries(files)) {
        // Put the old version back where the bump wrote, and the file is what it was.
        let restored = await Bun.file(`${tree}/${path}`).text();
        for (const place of VERSION_PLACES.filter((candidate) => candidate.path === path)) {
          restored = restored.replace(place.pattern, current);
        }
        expect([path, restored]).toEqual([path, text]);
      }
    });
  });

  test.each([
    ["the current version", "current"],
    ["an older version", "0.0.1"],
    ["a version with a leading v", "v41.0.0"],
    ["no version", "next"],
  ])("refuses %s, writing nothing", async (_case, asked) => {
    const files = await versionFiles();
    await withTree(files, async (tree) => {
      const current = (await readVersions(tree))[0]?.version ?? "";
      let version = asked;
      if (asked === "current") {
        version = current;
      }
      const refused = await bumpVersion(tree, version);
      expect(refused).toHaveLength(1);
      expect(versionsOf(await readVersions(tree))).toEqual(VERSION_PLACES.map(() => current));
    });
  });
});

describe("checking", () => {
  test("a place left behind is named with what it says and what the source says, and the script exits 1", async () => {
    const files = await versionFiles();
    const security = await Bun.file(`${CHECKOUT}SECURITY.md`).text();
    await withTree(files, async (tree) => {
      const current = (await readVersions(tree))[0]?.version ?? "";
      await Bun.write(
        `${tree}/SECURITY.md`,
        security.replace(`(current version ${current})`, "(current version 0.0.9)"),
      );
      expect(disagreements(await readVersions(tree))).toEqual([
        `SECURITY.md: 0.0.9, where apps/cli/package.json names ${current}`,
      ]);
      await Bun.write(
        `${tree}/scripts/bump-version.ts`,
        await Bun.file(`${CHECKOUT}scripts/bump-version.ts`).text(),
      );
      await Bun.write(
        `${tree}/scripts/version-places.ts`,
        await Bun.file(`${CHECKOUT}scripts/version-places.ts`).text(),
      );
      const policy = "apps/cli/src/upgrade/release-version.policy.ts";
      await Bun.write(`${tree}/${policy}`, await Bun.file(`${CHECKOUT}${policy}`).text());
      const checked = await runToEnd(["bun", "scripts/bump-version.ts", "--check"], {
        cwd: tree,
        env: RUNNING_BUN_ENV,
      });
      expect(checked.exit).toBe(1);
      expect(checked.stderr).toContain(`SECURITY.md: 0.0.9, where apps/cli/package.json names ${current}`);
    });
  });

  test("a place whose version cannot be found is named, and a bump refuses to write anything", async () => {
    const files = await versionFiles();
    await withTree({ ...files, "README.md": "seatd, with no version named\n" }, async (tree) => {
      const current = (await readVersions(tree))[0]?.version ?? "";
      expect(disagreements(await readVersions(tree))).toEqual([
        "README.md: found 0 versions where one was expected",
      ]);
      expect(await bumpVersion(tree, "41.0.0")).toEqual([
        "README.md: found 0 versions where one was expected",
      ]);
      expect((await readVersions(tree))[0]?.version).toBe(current);
    });
  });
});
