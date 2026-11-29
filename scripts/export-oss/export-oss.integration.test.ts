import { expect, setDefaultTimeout, test } from "bun:test";
import { runToEnd } from "../_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  CLEAN,
  exported,
  FOUND,
  HELD_PATHS,
  hitsOf,
  listing,
  MATCHED_TEXTS,
  NEUTRAL,
  TRACKED,
  withRepository,
} from "./_export-oss-rig.ts";

/**
 * The public export, run for real over a small git tree (_export-oss-rig.ts): what the copy holds, what the report
 * lists for it, and that the report never prints what it matched.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

test("copies the tracked files but the private ones, keeps a link a link, and drops the tool block", async () => {
  await withRepository(TRACKED, async (tree) => {
    const run = await exported(tree);
    expect(run.exit, run.stderr).toBe(FOUND);
    const kept = new Set(await listing(run.folder));
    expect([...TRACKED.keys(), "untracked.txt"].filter((path) => !kept.has(path))).toEqual([
      ".gitleaksignore",
      ".docs/notes.md",
      ".docs/bad-markers.txt",
      ".docs/oss-export-markers.txt",
      ".scratch/tracked.md",
      "untracked.txt",
    ]);
    expect([...kept].filter((path) => !TRACKED.has(path))).toEqual(["AGENTS.md"]);
    expect((await runToEnd(["readlink", "AGENTS.md"], { cwd: run.folder })).stdout).toBe("README.md\n");
    expect(await Bun.file(`${run.folder}/.gitignore`).text()).toBe("node_modules/\n\ndist/\n");
    // git's executable bit survives, and a plain file stays plain.
    const isRunnable = await Promise.all(
      ["tool.sh", "README.md"].map(
        async (path) => (await runToEnd(["test", "-x", path], { cwd: run.folder })).exit === 0,
      ),
    );
    expect(isRunnable).toEqual([true, false]);
  });
});

test("reports each marker once a file by class and path, counts the held paths apart, and prints no value", async () => {
  await withRepository(TRACKED, async (tree) => {
    const run = await exported(tree);
    expect(run.exit, run.stderr).toBe(FOUND);
    expect(hitsOf(run.stdout)).toEqual([
      "home-path\tapps/pipe/src/acp/held.test.ts",
      "home-path\tfixtures/screen-corpus/session.json",
      "home-path\tsrc/home.test.ts",
      "home-slug\tsrc/slug.test.ts",
      "host\tfixtures/captures/title.ansi",
      "host\tfixtures/screen-corpus/frames/session.json",
      "mailbox\tsrc/mailbox.ts",
      "person\tapps/pipe/src/acp/held.test.ts",
      "person\tfixtures/captures/prompt.ansi",
      "person\tfixtures/screen-corpus/session.json",
      "person\tsrc/home.test.ts",
      "person\tsrc/mailbox.ts",
      "person\tsrc/slug.test.ts",
      "tool\tapps/pipe/src/held.ts",
      "tool\tsrc/regex-case.ts",
      "tool\tsrc/tool-regex.ts",
      "tool\tsrc/tool.ts",
    ]);
    expect(run.stdout.trimEnd().split("\n").at(-1)).toBe(
      `summary: 3 hits under held paths (${HELD_PATHS}), 14 hits elsewhere`,
    );
    const printed = `${run.stdout}\n${run.stderr}`.toLowerCase();
    expect(MATCHED_TEXTS.filter((text) => printed.includes(text))).toEqual([]);
  });
});

test("passes a tree of neutral homes, example mailboxes and allowed tool words, and exits 0", async () => {
  await withRepository(NEUTRAL, async (tree) => {
    const run = await exported(tree);
    expect({ exit: run.exit, stdout: run.stdout }, run.stderr).toEqual({
      exit: CLEAN,
      stdout: `summary: 0 hits under held paths (${HELD_PATHS}), 0 hits elsewhere\n`,
    });
  });
});
