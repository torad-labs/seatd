import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { LONG_PAST, rewriteInStagedSecond, setUp, setUpGit } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  AST_GREP,
  BIOME,
  eachArgumentTool,
  INSTALLABLE_PACKAGES,
  INSTALLING_RUNNER,
  LOGGING_TOOLS,
  loggingTool,
  RUNNER_STAND_IN,
  runHook,
  SEAT_SOURCE,
} from "./_pre-commit-rig.ts";

/**
 * The pre-commit hook, run for real as git runs it, by the shell its first line names, in a git repository
 * written under /tmp. bun, Biome and ast-grep are stand-ins at the edge: scripts that log how they were
 * called, so a test reads which tools the hook ran on the staged files.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

describe("the pre-commit hook, on the staged files", () => {
  test("runs Biome and ast-grep on the staged file through the project's runner, which may not fetch them", async () => {
    const hook = await runHook(LOGGING_TOOLS);

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([
      "biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true apps/seat/seat.ts",
      "ast-grep scan apps/seat/seat.ts",
    ]);
  });

  test("hands each staged name to the tools whole, one holding a space or a letter outside ASCII included", async () => {
    const named = ["apps/seat/a seat.ts", "apps/seat/caf\u00E9.ts"];
    const sources = Object.fromEntries(named.map((path) => [path, "export const named = 1;\n"]));
    const hook = await runHook({
      ...RUNNER_STAND_IN,
      [BIOME]: eachArgumentTool("biome"),
      [AST_GREP]: eachArgumentTool("ast-grep"),
      ...sources,
    });
    const files = [...named, "apps/seat/seat.ts"];

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([
      "biome argument: check",
      "biome argument: --colors=off",
      "biome argument: --no-errors-on-unmatched",
      "biome argument: --files-ignore-unknown=true",
      ...files.map((file) => `biome argument: ${file}`),
      "ast-grep argument: scan",
      ...files.map((file) => `ast-grep argument: ${file}`),
    ]);
  });

  test("refuses the commit when Biome reports the staged file, once ast-grep has checked it too", async () => {
    const hook = await runHook({ ...LOGGING_TOOLS, [BIOME]: loggingTool("biome", 1) });

    expect(hook.exit).toBe(1);
    expect(hook.calls).toEqual([
      `biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true ${SEAT_SOURCE}`,
      `ast-grep scan ${SEAT_SOURCE}`,
    ]);
  });

  test("passes on what ast-grep says when it holds bytes that are not UTF-8, as a staged name may, as text", async () => {
    const saysLatinName = `#!/bin/sh\nprintf 'apps/seat/caf\\351.ts: an error\\n' >&2\nexit 1\n`;
    const hook = await runHook({ ...LOGGING_TOOLS, [AST_GREP]: saysLatinName });

    expect(hook.exit).toBe(1);
    expect(hook.stderr).toContain("apps/seat/caf\uFFFD.ts: an error");
    expect(hook.stderr).not.toContain("binary file matches");
  });
});

describe("the pre-commit hook, on which tools a staged file reaches", () => {
  test("hands both tools every staged file, TypeScript of any module kind or not", async () => {
    const hook = await runHook({
      ...LOGGING_TOOLS,
      "apps/seat/notes.md": "# notes\n",
      "apps/seat/tool.mts": "export const tool = 1;\n",
    });
    const files = "apps/seat/notes.md apps/seat/seat.ts apps/seat/tool.mts";

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([
      `biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true ${files}`,
      `ast-grep scan ${files}`,
    ]);
  });

  test("runs no tool and lets the commit through when only files outside the checked folders are staged", async () => {
    const hook = await runHook(
      { ...LOGGING_TOOLS, "docs/notes.md": "# notes\n" },
      { stagedBesideApps: ["docs/notes.md"] },
    );

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([]);
  });
});

/** Changes `apps/seat/seat.ts` on disk after it was staged. */
const changeTheSeatOnDisk = (tree: string): Promise<number> =>
  Bun.write(`${tree}${SEAT_SOURCE}`, "export const seat = 2;\n");

describe("the pre-commit hook, on whether it checks what the commit holds", () => {
  test("refuses a staged file whose copy on disk changed since, and names it whole, running no tool", async () => {
    // dash's echo would split the first name at its line feed and stop printing at the second's `\c`.
    const odd = ["apps/seat/line\nfeed.ts", "apps/seat/back\\cslash.ts"];
    const files = { ...LOGGING_TOOLS, ...Object.fromEntries(odd.map((name) => [name, "export {};\n"])) };
    const changeAllOnDisk = (tree: string): Promise<number[]> =>
      Promise.all(
        [SEAT_SOURCE, ...odd].map((name) => Bun.write(`${tree}${name}`, "export const seat = 2;\n")),
      );
    const hook = await runHook(files, { afterStaging: changeAllOnDisk });

    expect(hook.exit).toBe(1);
    expect(hook.calls).toEqual([]);
    for (const name of [SEAT_SOURCE, ...odd]) {
      expect(hook.stderr).toContain(`pre-commit: ${name} changed on disk after it was staged`);
    }
  });

  test("checks a commit by path, which commits the copy on disk, even when what was staged is older", async () => {
    const hook = await runHook(LOGGING_TOOLS, {
      afterStaging: changeTheSeatOnDisk,
      isCommitByPath: true,
    });

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([
      `biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true ${SEAT_SOURCE}`,
      `ast-grep scan ${SEAT_SOURCE}`,
    ]);
  });

  test("checks a staged file whose mode alone changed on disk since, which the tools read the same", async () => {
    const hook = await runHook(LOGGING_TOOLS, {
      afterStaging: (tree: string) => setUp(["chmod", "+x", `${tree}${SEAT_SOURCE}`], { cwd: tree }),
    });

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([
      `biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true ${SEAT_SOURCE}`,
      `ast-grep scan ${SEAT_SOURCE}`,
    ]);
  });
});

describe("the pre-commit hook, on marks that tell git to take a file on disk as staged", () => {
  for (const mark of ["--assume-unchanged", "--skip-worktree"]) {
    test(`refuses a staged file marked ${mark} whose copy on disk changed since, leaving the mark`, async () => {
      const hook = await runHook(LOGGING_TOOLS, {
        afterStaging: async (tree: string) => {
          await setUpGit(tree, "update-index", mark, "--", SEAT_SOURCE);
          await changeTheSeatOnDisk(tree);
        },
      });

      expect(hook.exit).toBe(1);
      expect(hook.calls).toEqual([]);
      expect(hook.stderr).toContain(`pre-commit: ${SEAT_SOURCE} changed on disk after it was staged`);
      expect(hook.isIndexChanged).toBe(false);
    });
  }
});

describe("the pre-commit hook, on the lines it drops from what ast-grep says", () => {
  /** The warning ast-grep's package prints at each run, the first of the noise file's lines. */
  const warning = "[warn] postinstall script did not run; falling back to runtime binary resolution.";
  /** A finding that holds the warning's words, which no whole line of the noise file is. */
  const finding = "apps/seat/seat.ts: an error, since the postinstall script did not run";
  /** An ast-grep that prints its package's warning and the finding, then fails. */
  const saysWarningAndFinding = `#!/bin/sh\nprintf '%s\\n' '${warning}' '${finding}' >&2\nexit 1\n`;

  test("drops the warning's whole line and keeps a finding that holds its words", async () => {
    const hook = await runHook({ ...LOGGING_TOOLS, [AST_GREP]: saysWarningAndFinding });

    expect(hook.exit).toBe(1);
    expect(hook.stderr).toContain(finding);
    expect(hook.stderr).not.toContain(warning);
  });

  test("drops only the noise when the noise file holds blank lines, which would match every line", async () => {
    const hook = await runHook({
      ...LOGGING_TOOLS,
      [AST_GREP]: saysWarningAndFinding,
      "scripts/postinstall-noise.txt": `${warning}\n\n  \nEnable postinstall to avoid the per-invocation overhead.\n`,
    });

    expect(hook.exit).toBe(1);
    expect(hook.stderr).toContain(finding);
    expect(hook.stderr).not.toContain(warning);
  });

  test("keeps every line when the noise file is missing", async () => {
    const hook = await runHook(
      { ...LOGGING_TOOLS, [AST_GREP]: saysWarningAndFinding },
      { afterStaging: (tree: string) => Bun.file(`${tree}scripts/postinstall-noise.txt`).delete() },
    );

    expect(hook.exit).toBe(1);
    expect(hook.stderr).toContain(warning);
    expect(hook.stderr).toContain(finding);
  });
});

describe("the pre-commit hook, on the checkout's index", () => {
  test("checks a staged file whose stat alone changed on disk since, and leaves the checkout's index as it was", async () => {
    // git diff, finding the copy on disk the same as the staged one, would write the new stat into the index it read.
    const hook = await runHook(LOGGING_TOOLS, {
      afterStaging: (tree: string) =>
        setUp(["touch", "-t", LONG_PAST, `${tree}${SEAT_SOURCE}`], { cwd: tree }),
    });

    expect(hook.exit).toBe(0);
    expect(hook.isIndexChanged).toBe(false);
    expect(hook.calls).toEqual([
      `biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true ${SEAT_SOURCE}`,
      `ast-grep scan ${SEAT_SOURCE}`,
    ]);
  });

  test("refuses a staged file changed in the second it was staged, which only its content tells", async () => {
    const hook = await runHook(LOGGING_TOOLS, {
      afterStaging: (tree: string) =>
        rewriteInStagedSecond(tree, { path: SEAT_SOURCE, text: "export const seat = 2;\n" }),
    });

    expect(hook.exit).toBe(1);
    expect(hook.calls).toEqual([]);
    expect(hook.stderr).toContain(`pre-commit: ${SEAT_SOURCE} changed on disk after it was staged`);
  });

  test("refuses the commit, running no tool, when git cannot list the staged files", async () => {
    const hook = await runHook(LOGGING_TOOLS, {
      afterStaging: (tree: string) => Bun.write(`${tree}.git/index`, "not an index"),
    });

    expect(hook.exit).toBe(1);
    expect(hook.calls).toEqual([]);
    expect(hook.stderr).toContain("git could not list the staged files");
  });
});

describe("the pre-commit hook, when no bun is on PATH", () => {
  test("refuses the commit, saying why, rather than leave the tools' runner unfound, in a checkout that has them", async () => {
    const installed = { "node_modules/.bin/biome": "", "node_modules/.bin/ast-grep": "" };
    const hook = await runHook(installed, { isBunOffPath: true });

    expect(hook.exit).toBe(1);
    expect(hook.calls).toEqual([]);
    expect(hook.stderr).toContain("pre-commit: bun is not on PATH, and Biome and ast-grep run through it.");
  });
});

describe("the pre-commit hook, when the checkout has no tools", () => {
  test("installs no packages, by bun install or any other way, so a first commit in a new worktree adds no node_modules", async () => {
    const hook = await runHook({ ...INSTALLABLE_PACKAGES, ...INSTALLING_RUNNER });

    expect(hook.exit).toBe(0);
    expect(hook.calls.filter((call) => call.startsWith("bun install"))).toEqual([]);
    expect(hook.calls).toEqual([]);
    expect(hook.hasNodeModules).toBe(false);
  });

  test("lets the commit through with a line naming both tools as unchecked and bun install as the way to have them", async () => {
    const hook = await runHook({ "bin/bun": loggingTool("bun") });

    expect(hook.exit).toBe(0);
    expect(hook.stderr).toContain(
      "pre-commit: not installed in this checkout: Biome and ast-grep, so neither tool checked the staged files.",
    );
    expect(hook.stderr).toContain("pre-commit: run bun install to have them checked at commit time");
  });

  test("lets the commit through when no bun is on PATH either, since it would run nothing", async () => {
    const hook = await runHook({}, { isBunOffPath: true });

    expect(hook.exit).toBe(0);
    expect(hook.stderr).toContain("pre-commit: not installed in this checkout: Biome and ast-grep,");
    expect(hook.stderr).not.toContain("bun is not on PATH");
  });

  test("names the one tool missing when the other is installed, and runs neither", async () => {
    const withoutAstGrep = Object.fromEntries(
      Object.entries(LOGGING_TOOLS).filter(([path]) => path !== "node_modules/.bin/ast-grep"),
    );
    const hook = await runHook(withoutAstGrep);

    expect(hook.exit).toBe(0);
    expect(hook.calls).toEqual([]);
    expect(hook.stderr).toContain("pre-commit: not installed in this checkout: ast-grep,");
  });
});
