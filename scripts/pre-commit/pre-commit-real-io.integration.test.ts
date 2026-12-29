import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { linkNodeModules } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { runHook, SEAT_SOURCE } from "./_pre-commit-rig.ts";

/**
 * The pre-commit hook with the real Biome and ast-grep this checkout installed, and the project's own configs, in a
 * git repository written under /tmp. The hook hands both tools every staged name, so a staged file neither tool
 * reads must not fail the commit.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const REPO = Bun.fileURLToPath(new URL("../..", import.meta.url));

/** A shell script, a JSON file and Markdown, which the hook stages beside the TypeScript every run stages. */
const OTHER_FILES = {
  "scripts/tool.sh": "#!/bin/sh\necho seat\n",
  "apps/seat/settings.json": '{ "seat": 1 }\n',
  "apps/seat/notes.md": "# Notes\n",
};

describe("the pre-commit hook, with the real tools", () => {
  test("lets a commit through that stages a shell script, JSON and Markdown beside clean TypeScript", async () => {
    const files = {
      ...OTHER_FILES,
      "biome.jsonc": await Bun.file(`${REPO}biome.jsonc`).text(),
      "sgconfig.yml": `ruleDirs: [${REPO}ast-grep/rules]\nutilDirs: [${REPO}ast-grep/utils]\n`,
    };
    const hook = await runHook(files, {
      stagedBesideApps: [SEAT_SOURCE, "scripts/tool.sh"],
      afterStaging: linkNodeModules,
    });

    // A resource runner may report its scope on stderr even when both tools pass.
    expect(hook.exit, hook.stderr).toBe(0);
    // The hook lets a commit through unchecked when the tools are missing, so a pass alone does not say they ran.
    expect(hook.stderr).not.toContain("not installed in this checkout");
  });
});
