import { expect, test } from "bun:test";
import { agyFixturePathOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";

/*
 * Integration test for reading `agy`'s MCP catalog on a real folder tree: a server is found in the folder `agy` names
 * after it (`Claude Browser` in `Claude_Browser`), under the name Desktop gave it, and the folders listed as the
 * servers `agy` knows, which the `--sync-agy` mirror tells a direct call's server by.
 */

// Integration tests run concurrently (bunfig.toml), so each test makes and removes its own folder.
async function inTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = `/tmp/seatd-acp-catalog-${crypto.randomUUID()}`;
  try {
    await run(root);
  } finally {
    await Bun.$`rm -rf ${root}`.quiet();
  }
}

test("the servers agy knows are its catalog's folders that hold a tool, named as agy names them", async () => {
  await inTempRoot(async (root) => {
    await Bun.write(`${agyFixturePathOf(root, "antigravity-cli/mcp")}/Claude_Browser/navigate.json`, "{}");
    await Bun.write(`${agyFixturePathOf(root, "antigravity-cli/mcp")}/team-memory/recall.json`, "{}");
    await Bun.write(`${agyFixturePathOf(root, "antigravity-cli/mcp")}/team-memory/instructions.md`, "Memory");
    await Bun.write(
      `${agyFixturePathOf(root, "antigravity-cli/mcp")}/never_declared/instructions.md`,
      "No tools",
    );
    expect(await createTranslatorAgyState(root).listCatalogServers()).toEqual([
      "Claude_Browser",
      "team-memory",
    ]);
    expect(await createTranslatorAgyState(`${root}/missing`).listCatalogServers()).toEqual([]);
    expect(await createTranslatorAgyState(undefined).listCatalogServers()).toEqual([]);
  });
});
