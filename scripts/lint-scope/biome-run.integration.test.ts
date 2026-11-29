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

/** What `noneLinted` makes of Biome's report on `paths` of a tree holding `files` and this repository's config. */
async function verdictOn(
  files: Readonly<Record<string, string>>,
  paths: readonly string[],
): Promise<string | undefined> {
  const config = { "biome.jsonc": await Bun.file(`${REPO}biome.jsonc`).text() };
  return await withTree({ ...files, ...config }, async (tree) => {
    await linkNodeModules(tree);
    const run = await runToEnd(toolCommand("biome", ...BIOME_FLAGS, "--", ...paths), { cwd: tree });
    return noneLinted(`${run.stdout}\n${run.stderr}`);
  });
}

describe("noneLinted, on what Biome read of the paths a change reaches", () => {
  test("names the whole tree's reason when the change is Markdown alone, which Biome reads none of", async () => {
    expect(await verdictOn({ "README.md": "# seatd\n" }, ["README.md"])).toBe(
      "Biome lints none of the paths a change reaches",
    );
  });

  test("names it when every changed source is in a folder biome.jsonc leaves out", async () => {
    expect(await verdictOn({ "fixtures/a.ts": "export const a = 1;\n" }, ["fixtures/a.ts"])).toBe(
      "Biome lints none of the paths a change reaches",
    );
  });

  test("names none when Biome reads a source beside the Markdown", async () => {
    const files = { "README.md": "# seatd\n", "scripts/a.ts": "export const a = 1;\n" };

    expect(await verdictOn(files, ["README.md", "scripts/a.ts"])).toBeUndefined();
  });

  test("names the whole tree's reason when the report holds no count, so what Biome read is unknown", () => {
    expect(noneLinted("Biome said something else.\n")).toBe(
      "Biome printed no count of the files it read among the paths a change reaches",
    );
  });
});
