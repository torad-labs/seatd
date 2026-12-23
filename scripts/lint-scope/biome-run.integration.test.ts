import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { linkNodeModules, runToEnd, withTree } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { toolCommand } from "../tool-command.ts";
import { BIOME_FLAGS, noneLinted } from "./biome-run.ts";

/**
 * What the check makes of the report Biome prints for the paths a change reaches, from the real Biome the lock file
 * pins, run as the check runs it with this repository's config, over a tree written under /tmp.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const REPO = Bun.fileURLToPath(new URL("../..", import.meta.url));

async function verdictOn(tree: string, paths: readonly string[]): Promise<string | undefined> {
  const run = await runToEnd(toolCommand("biome", ...BIOME_FLAGS, "--", ...paths), { cwd: tree });
  return noneLinted(`${run.stdout}\n${run.stderr}`);
}

describe("noneLinted, on what Biome read of the paths a change reaches", () => {
  test("a change needs at least one lintable source beside Markdown and excluded fixtures", async () => {
    const ignored = { "README.md": "# seatd\n", "fixtures/a.ts": "export const a = 1;\n" };
    const files = { ...ignored, "scripts/a.ts": "export const a = 1;\n" };
    const config = await Bun.file(`${REPO}biome.jsonc`).text();
    await withTree({ ...files, "biome.jsonc": config }, async (tree) => {
      await linkNodeModules(tree);
      expect(await verdictOn(tree, Object.keys(ignored))).toBe(
        "Biome lints none of the paths a change reaches",
      );
      expect(await verdictOn(tree, Object.keys(files))).toBeUndefined();
    });
  });

  test("names the whole tree's reason when the report holds no count, so what Biome read is unknown", () => {
    expect(noneLinted("Biome said something else.\n")).toBe(
      "Biome printed no count of the files it read among the paths a change reaches",
    );
  });
});
