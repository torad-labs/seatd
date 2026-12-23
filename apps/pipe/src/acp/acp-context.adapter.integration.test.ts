import { expect, test } from "bun:test";
import { agyFixturePathOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import type { AcpSessionDeps } from "./acp.types.ts";
import { agyEdgesOf } from "./acp-agy-edges.adapter.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";

/*
 * Integration test for reading `agy`'s MCP catalog on a real folder tree: a server is found in the folder `agy` names
 * after it (`Claude Browser` in `Claude_Browser`), under the name Desktop gave it, and the folders listed as the
 * servers `agy` knows, which the `--sync-agy` mirror tells a direct call's server by.
 */

const NAVIGATE_BYTES = 30;

// Integration tests run concurrently (bunfig.toml), so each test makes and removes its own folder.
async function inTempRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = `/tmp/seatd-acp-catalog-${crypto.randomUUID()}`;
  try {
    await run(root);
  } finally {
    await Bun.$`rm -rf ${root}`.quiet();
  }
}

test("only session mode exposes the agy catalog, under Desktop names and with optional descriptions", async () => {
  await inTempRoot(async (root) => {
    await Bun.write(
      `${agyFixturePathOf(root, "antigravity-cli/mcp")}/Claude_Browser/navigate.json`,
      JSON.stringify({ description: "Opens a page" }),
    );
    await Bun.write(
      `${agyFixturePathOf(root, "antigravity-cli/mcp")}/Desktop_Commander/read_file.json`,
      JSON.stringify({ description: "Reads a file" }),
    );
    const catalogFor = (mode: "off" | "session"): AcpSessionDeps["readAgyCatalog"] =>
      agyEdgesOf({ cwd: root, configDir: undefined, agy: createTranslatorAgyState(root, mode) })
        .readAgyCatalog;
    expect(catalogFor("off")).toBeUndefined();
    const readCatalog = catalogFor("session");
    if (readCatalog === undefined) {
      throw new Error("session mode did not expose the catalog");
    }
    const catalog = await readCatalog(["Claude Browser", "Desktop Commander", "never connected"]);
    expect(catalog.map((server) => [server.name, server.tools.map((tool) => tool.description)])).toEqual([
      ["Claude Browser", ["Opens a page"]],
      ["Desktop Commander", ["Reads a file"]],
    ]);
    // A status read of that very same tool must not surface the description.
    const [status] = await readCatalog(["Claude Browser"], { isDescribed: false });
    expect(status?.tools).toEqual([{ name: "navigate", bytes: NAVIGATE_BYTES }]);
    expect(status?.writtenAtMs ?? 0).toBeGreaterThan(0);
  });
});

test("the servers agy knows are its catalog's folders that hold a tool, named as agy names them", async () => {
  await inTempRoot(async (root) => {
    await Bun.write(`${agyFixturePathOf(root, "antigravity-cli/mcp")}/Claude_Browser/navigate.json`, "{}");
    await Bun.write(`${agyFixturePathOf(root, "antigravity-cli/mcp")}/team-memory/recall.json`, "{}");
    await Bun.write(`${agyFixturePathOf(root, "antigravity-cli/mcp")}/team-memory/instructions.md`, "Memory");
    await Bun.write(
      `${agyFixturePathOf(root, "antigravity-cli/mcp")}/never_declared/instructions.md`,
      "No tools",
    );
    expect(await createTranslatorAgyState(root, "session").listCatalogServers()).toEqual([
      "Claude_Browser",
      "team-memory",
    ]);
    expect(await createTranslatorAgyState(`${root}/missing`, "session").listCatalogServers()).toEqual([]);
    expect(await createTranslatorAgyState(undefined, "session").listCatalogServers()).toEqual([]);
  });
});
