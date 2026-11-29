import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { setUp, setUpGit } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { LOGGING_TOOLS, runHook, SEAT_SOURCE } from "./_pre-commit-rig.ts";

/**
 * The pre-commit hook on staged names that hold no source of their own, run as pre-commit.integration.test.ts runs it:
 * a symbolic link, whose object is the path it points to, and a submodule, a folder on disk whose files the commit
 * does not hold. bun, Biome and ast-grep are stand-ins that log how they were called.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

/** A commit's name as a submodule's entry holds it, which no object here need match. */
const SUBMODULE_COMMIT = "1111111111111111111111111111111111111111";

/** The symbolic link a test commits, then stages again as a file. */
const LINK = "apps/seat/link.ts";

describe("the pre-commit hook, on a staged change of type", () => {
  test("checks a staged file that was a symbolic link in the last commit", async () => {
    const hook = await runHook(LOGGING_TOOLS, {
      afterStaging: async (tree: string) => {
        await setUp(["ln", "-s", "seat.ts", `${tree}${LINK}`], { cwd: tree });
        await setUpGit(tree, "add", "--", LINK);
        await setUpGit(tree, "commit", "-q", "-m", "a link");
        await Bun.file(`${tree}${LINK}`).delete();
        await Bun.write(`${tree}${LINK}`, "export const link = 1;\n");
        await setUpGit(tree, "add", "--", LINK);
      },
    });

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([
      `biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true ${LINK}`,
      `ast-grep scan ${LINK}`,
    ]);
  });
});

describe("the pre-commit hook, on a staged symbolic link", () => {
  test("leaves out a staged link, whose object is the path it points to, even a link to a folder", async () => {
    const folderLink = "apps/seat/scripts";
    const hook = await runHook(LOGGING_TOOLS, {
      afterStaging: async (tree: string) => {
        await setUp(["ln", "-s", "seat.ts", `${tree}${LINK}`], { cwd: tree });
        await setUp(["ln", "-s", "../../scripts", `${tree}${folderLink}`], { cwd: tree });
        await setUpGit(tree, "add", "--", LINK, folderLink);
      },
    });

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([
      `biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true ${SEAT_SOURCE}`,
      `ast-grep scan ${SEAT_SOURCE}`,
    ]);
  });

  test("runs no tool for a commit of links alone", async () => {
    const hook = await runHook(LOGGING_TOOLS, {
      stagedBesideApps: [],
      afterStaging: async (tree: string) => {
        await setUp(["ln", "-s", "seat.ts", `${tree}${LINK}`], { cwd: tree });
        await setUpGit(tree, "add", "--", LINK);
      },
    });

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([]);
  });
});

describe("the pre-commit hook, on a staged submodule, and a link that changed on disk", () => {
  test("leaves out a staged submodule, a folder on disk whose files the commit does not hold", async () => {
    const submodule = "apps/vendor/lib";
    const hook = await runHook(LOGGING_TOOLS, {
      afterStaging: async (tree: string) => {
        await setUp(["mkdir", "-p", `${tree}${submodule}`], { cwd: tree });
        await setUpGit(
          tree,
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${SUBMODULE_COMMIT},${submodule}`,
        );
      },
    });

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([
      `biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true ${SEAT_SOURCE}`,
      `ast-grep scan ${SEAT_SOURCE}`,
    ]);
  });

  test("commits a staged submodule whose own files changed on disk, which the commit does not hold", async () => {
    const submodule = "apps/vendor/lib";
    const hook = await runHook(LOGGING_TOOLS, {
      afterStaging: async (tree: string) => {
        await setUpGit(tree, "init", "-q", submodule);
        await Bun.write(`${tree}${submodule}/vendored.ts`, "export const vendored = 1;\n");
        await setUpGit(`${tree}${submodule}`, "add", "--", "vendored.ts");
        await setUpGit(`${tree}${submodule}`, "commit", "-q", "-m", "vendored");
        await setUpGit(tree, "add", "--", submodule);
        await Bun.write(`${tree}${submodule}/vendored.ts`, "export const vendored = 2;\n");
      },
    });

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([
      `biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true ${SEAT_SOURCE}`,
      `ast-grep scan ${SEAT_SOURCE}`,
    ]);
  });

  test("commits a staged link that points elsewhere on disk, since the tools read neither", async () => {
    const hook = await runHook(LOGGING_TOOLS, {
      afterStaging: async (tree: string) => {
        await setUp(["ln", "-s", "seat.ts", `${tree}${LINK}`], { cwd: tree });
        await setUpGit(tree, "add", "--", LINK);
        await setUp(["ln", "-sf", "elsewhere.ts", `${tree}${LINK}`], { cwd: tree });
      },
    });

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([
      `biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true ${SEAT_SOURCE}`,
      `ast-grep scan ${SEAT_SOURCE}`,
    ]);
  });
});

describe("the pre-commit hook, on a staged file that became a link on disk", () => {
  test("refuses the commit, since the tools would leave out the link and never read the staged file", async () => {
    const hook = await runHook(LOGGING_TOOLS, {
      afterStaging: async (tree: string) => {
        await Bun.file(`${tree}${SEAT_SOURCE}`).delete();
        await setUp(["ln", "-s", "elsewhere.ts", `${tree}${SEAT_SOURCE}`], { cwd: tree });
      },
    });

    expect(hook.exit).toBe(1);
    expect(hook.stderr).toContain(`pre-commit: ${SEAT_SOURCE} changed on disk after it was staged`);
    expect(hook.calls).toEqual([]);
  });
});
