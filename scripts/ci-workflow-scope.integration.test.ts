import { expect, setDefaultTimeout, test } from "bun:test";
import { setUp, setUpGit, withTree } from "./_temp-tree.ts";
import { evaluatePullRequestScope } from "./ci-workflow-scope.ts";
import { commitOnMain } from "./lint-scope/_lint-scope-tree.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const BASE_TREE = {
  "CONTRIBUTING.md": "# Contributing\n",
  "docs/architecture.md": "# Architecture\n",
  "apps/cli/src/main.ts": "export const cli = 1;\n",
  "apps/cli/src/main.test.ts": "export const cliTest = 1;\n",
};

async function revParse(root: string, rev: string): Promise<string> {
  return (await setUpGit(root, "rev-parse", rev)).trim();
}

test("a prose-only pull request passes whitespace checks and skips matrix and macOS packaging", async () => {
  await withTree(BASE_TREE, async (root) => {
    await commitOnMain(root);
    const baseSha = await revParse(root, "main");
    await setUpGit(root, "checkout", "-qb", "docs/pipes");
    await Bun.write(`${root}/docs/pipes-and-workflows.md`, "# Pipes and workflows\n\nClean prose.\n");
    await setUpGit(root, "add", "-A");
    await setUpGit(root, "commit", "-qm", "docs: design");
    const headSha = await revParse(root, "HEAD");

    const result = await evaluatePullRequestScope({ cwd: root, baseSha, headSha });
    expect(result).toEqual({
      ci: "prose",
      packaged: "skip",
      reason: "1 unconsumed prose file(s) changed",
    });
  });
});

test("a prose-only pull request with trailing whitespace is refused instead of silently passing", async () => {
  await withTree(BASE_TREE, async (root) => {
    await commitOnMain(root);
    const baseSha = await revParse(root, "main");
    await setUpGit(root, "checkout", "-qb", "docs/whitespace");
    await Bun.write(`${root}/docs/architecture.md`, "# Architecture   \n");
    await setUpGit(root, "add", "-A");
    await setUpGit(root, "commit", "-qm", "docs: trailing spaces");
    const headSha = await revParse(root, "HEAD");

    const result = await evaluatePullRequestScope({ cwd: root, baseSha, headSha });
    expect("fault" in result).toBe(true);
  });
});

test("a mixed PR whose tip commit is Markdown still runs full CI and packaged checks", async () => {
  await withTree(BASE_TREE, async (root) => {
    await commitOnMain(root);
    const baseSha = await revParse(root, "main");
    await setUpGit(root, "checkout", "-qb", "feat/mixed");
    await Bun.write(`${root}/apps/cli/src/main.ts`, "export const cli = 2;\n");
    await setUpGit(root, "add", "-A");
    await setUpGit(root, "commit", "-qm", "feat: code change");

    // Second commit touches only Markdown, and main also advances independently.
    await Bun.write(`${root}/CONTRIBUTING.md`, "# Contributing\n\nUpdated note.\n");
    await setUpGit(root, "add", "-A");
    await setUpGit(root, "commit", "-qm", "docs: note");
    const headSha = await revParse(root, "HEAD");

    await setUpGit(root, "checkout", "-q", "main");
    await Bun.write(`${root}/docs/other.md`, "# Other\n");
    await setUpGit(root, "add", "-A");
    await setUpGit(root, "commit", "-qm", "docs: main moved");
    const movedBaseSha = await revParse(root, "main");
    expect(movedBaseSha).not.toBe(baseSha);

    const result = await evaluatePullRequestScope({ cwd: root, baseSha: movedBaseSha, headSha });
    expect(result).toMatchObject({ ci: "full", packaged: "run" });
  });
});

test("deleting a test, renaming code to prose, or replacing prose with a symlink runs the full checks", async () => {
  await withTree(BASE_TREE, async (root) => {
    await commitOnMain(root);
    const baseSha = await revParse(root, "main");

    await setUpGit(root, "checkout", "-qb", "delete-test");
    await setUpGit(root, "rm", "-q", "apps/cli/src/main.test.ts");
    await Bun.write(`${root}/CONTRIBUTING.md`, "# Contributing\n\nNote.\n");
    await setUpGit(root, "add", "-A");
    await setUpGit(root, "commit", "-qm", "test: deleted");
    const deletedHead = await revParse(root, "HEAD");
    // Deleting a non-product test skips macOS archive build but MUST run full CI test shards.
    expect(await evaluatePullRequestScope({ cwd: root, baseSha, headSha: deletedHead })).toMatchObject({
      ci: "full",
      packaged: "skip",
    });

    await setUpGit(root, "checkout", "-qb", "rename-code", baseSha);
    await setUpGit(root, "mv", "apps/cli/src/main.ts", "docs/was-code.md");
    await setUpGit(root, "commit", "-qm", "chore: move");
    const renamedHead = await revParse(root, "HEAD");
    expect(await evaluatePullRequestScope({ cwd: root, baseSha, headSha: renamedHead })).toMatchObject({
      ci: "full",
      packaged: "run",
    });

    await setUpGit(root, "checkout", "-qb", "symlink-prose", baseSha);
    await setUp(["ln", "-s", "../CONTRIBUTING.md", `${root}/docs/linked.md`], { cwd: root });
    await setUpGit(root, "add", "-A");
    await setUpGit(root, "commit", "-qm", "docs: link");
    const linkedHead = await revParse(root, "HEAD");
    expect(await evaluatePullRequestScope({ cwd: root, baseSha, headSha: linkedHead })).toMatchObject({
      ci: "full",
      packaged: "run",
    });
  });
});

test("a criss-cross merge history with multiple merge bases falls back conservatively to full checks", async () => {
  await withTree(BASE_TREE, async (root) => {
    await commitOnMain(root);
    const forkSha = await revParse(root, "main");

    // Sibling A edits only prose.
    await setUpGit(root, "checkout", "-qb", "side-a", forkSha);
    await Bun.write(`${root}/docs/architecture.md`, "# Architecture\n\nSide A prose.\n");
    await setUpGit(root, "add", "-A");
    await setUpGit(root, "commit", "-qm", "docs: side a");
    const sideA = await revParse(root, "HEAD");

    // Sibling B adds runtime code.
    await setUpGit(root, "checkout", "-qb", "side-b", forkSha);
    await Bun.write(`${root}/apps/cli/src/runtime-added.ts`, "export const added = 1;\n");
    await setUpGit(root, "add", "-A");
    await setUpGit(root, "commit", "-qm", "feat: side b");
    const sideB = await revParse(root, "HEAD");

    // Base merges A and B, retaining both changes.
    await setUpGit(root, "checkout", "-q", "main");
    await setUpGit(root, "reset", "--hard", sideA);
    await setUpGit(root, "merge", "--no-ff", "-qm", "merge b into main", sideB);
    const baseSha = await revParse(root, "main");

    // Head independently merges B with -s ours (dropping runtime-added.ts) and adds a prose guide.
    await setUpGit(root, "checkout", "-qb", "criss-cross", sideA);
    await setUpGit(root, "merge", "-s", "ours", "--no-ff", "-qm", "ours merge b", sideB);
    await Bun.write(`${root}/docs/guide.md`, "# Guide\n");
    await setUpGit(root, "add", "-A");
    await setUpGit(root, "commit", "-qm", "docs: guide");
    const headSha = await revParse(root, "HEAD");

    const bases = (await setUpGit(root, "merge-base", "--all", baseSha, headSha)).trim().split("\n");
    expect(bases.length).toBe(2);

    expect(await evaluatePullRequestScope({ cwd: root, baseSha, headSha })).toMatchObject({
      ci: "full",
      packaged: "run",
    });
  });
});

test("missing or unreachable base SHAs fall back conservatively to full checks", async () => {
  await withTree(BASE_TREE, async (root) => {
    await commitOnMain(root);
    const headSha = await revParse(root, "HEAD");
    expect(await evaluatePullRequestScope({ cwd: root, baseSha: "", headSha })).toMatchObject({
      ci: "full",
      packaged: "run",
    });
    expect(
      await evaluatePullRequestScope({
        cwd: root,
        baseSha: "ffffffffffffffffffffffffffffffffffffffff",
        headSha,
      }),
    ).toMatchObject({ ci: "full", packaged: "run" });
  });
});
