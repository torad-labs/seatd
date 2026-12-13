import { expect, test } from "bun:test";
import { ESC, isolated, newRoot } from "./_attach-run-fixtures.ts";
import { changes, commit, git, NOTE } from "./_fleet-changes.ts";
import { reportedTask } from "./_fleet-review.ts";

const SHORT = 12;
const LARGE = 100_000;
const PATCH_LIMIT = 32_768;
const RIGHT_TO_LEFT_OVERRIDE = 0x20_2e;
const RTL = String.fromCharCode(RIGHT_TO_LEFT_OVERRIDE);

test(
  "one commit shared by several visible attempts and worktrees contributes its paths and stats once",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const repo = `${root}/project`;
    const first = await commit(repo, "before\n");
    git(repo, "worktree", "add", "--detach", "-q", `${root}/linked`, first);
    const second = await commit(`${root}/other`, "two\nlines\n", "sha256");
    const tasks = [
      reportedTask(first.slice(0, SHORT).toUpperCase()),
      { ...reportedTask(first, "manual"), id: "confirmed" },
      { ...reportedTask(first), id: "old", state: "failed" },
      { ...reportedTask(second), id: "second" },
    ];
    const out = await changes(
      root,
      tasks,
      "--repo",
      "project",
      "--repo",
      "linked",
      "--repo",
      "other",
      "--json",
    );
    expect(out.map((line) => JSON.parse(line))).toMatchObject([
      {
        ok: true,
        result: {
          commits: [
            {
              commit: first,
              repos: [
                git(repo, "rev-parse", "--show-toplevel"),
                git(`${root}/linked`, "rev-parse", "--show-toplevel"),
              ],
              tasks: [
                { id: "build", attempt: 2, state: "reported" },
                { id: "confirmed", state: "verified" },
              ],
              files: [NOTE],
              stats: { files: 1, insertions: 1, deletions: 0 },
            },
            { commit: second, files: [NOTE], stats: { files: 1, insertions: 2, deletions: 0 } },
          ],
          stats: { files: 2, insertions: 3, deletions: 0 },
          omitted: [],
          errors: [],
        },
      },
    ]);
    expect(out.join("")).not.toContain('"diff"');
    expect(out.join("")).not.toContain('"old"');
  }),
);

test(
  "a merge measures only the change against its first parent and separates binary files from line counts",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const repo = `${root}/repo`;
    const first = await commit(repo, "before\n");
    await Bun.write(`${repo}/${NOTE}`, "after\n");
    await Bun.write(`${repo}/binary`, "a\0b");
    git(repo, "add", "--", NOTE, "binary");
    const tree = git(repo, "write-tree");
    const other = git(repo, "commit-tree", "HEAD^{tree}", "-m", "side");
    const merge = git(repo, "commit-tree", tree, "-p", first, "-p", other, "-m", "merge");
    const out = await changes(root, [reportedTask(merge)], "--repo", "repo", "--diff", "--json");
    expect(out.map((line) => JSON.parse(line))).toMatchObject([
      {
        result: {
          stats: { files: 2, insertions: 1, deletions: 1, binaryFiles: 1 },
          commits: [
            { commit: merge, diff: expect.stringContaining("-before\n+after"), isDiffTruncated: false },
          ],
        },
      },
    ]);
  }),
);

test(
  "unusable roots, missing and non-commit results stay explicit without discovering a parent repository",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const hash = await commit(root, "source\n");
    await Bun.write(`${root}/nested/file`, "");
    const tree = git(root, "rev-parse", "HEAD^{tree}");
    const repo = git(root, "rev-parse", "--show-toplevel");
    const out = await changes(
      root,
      [
        reportedTask(hash),
        { ...reportedTask("HEAD"), id: "branch" },
        { ...reportedTask("deadbeef0000"), id: "missing" },
        { ...reportedTask(tree), id: "tree" },
      ],
      "--repo",
      "nested",
      "--repo",
      ".",
      "--json",
    );
    expect(out.map((line) => JSON.parse(line))).toMatchObject([
      {
        result: {
          commits: [{ commit: hash, repos: [repo] }],
          errors: [{ repo: `${repo}/nested` }],
          omitted: expect.arrayContaining([
            expect.objectContaining({ id: "branch", reason: "not a Git commit ID" }),
            expect.objectContaining({ id: "missing", reason: "missing local object" }),
            expect.objectContaining({ id: "tree", reason: "not a commit" }),
          ]),
        },
      },
    ]);
  }),
);

test(
  "diff is bounded, quotes unusual filenames and shows committed text without running repository drivers",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const repo = `${root}/repo`;
    const hash = await commit(repo, `${ESC}[31mchanged${RTL}\n${"x".repeat(LARGE)}\ntail-not-shown\n`);
    const marker = `${root}/ran`;
    await Bun.write(`${repo}/.gitattributes`, "* filter=fixture diff=fixture\n");
    await Bun.write(`${repo}/${NOTE}`, "private-dirty-content");
    for (const key of [
      "core.fsmonitor",
      "diff.external",
      "diff.fixture.textconv",
      "diff.fixture.command",
      "filter.fixture.clean",
    ]) {
      git(repo, "config", key, `touch '${marker}'; cat`);
    }
    git(repo, "config", "diff.orderFile", "/nonexistent");
    const tasks = [reportedTask(hash)];
    const text = (await changes(root, tasks, "--repo", "repo", "--diff")).join("\n");
    expect(text).toContain(JSON.stringify(NOTE));
    expect(text).toContain("@@");
    expect(text).toContain(`+${JSON.stringify(ESC).slice(1, -1)}[31mchanged`);
    expect(text).toContain("truncated");
    expect(text).not.toContain(ESC);
    expect(text).not.toContain(RTL);
    expect(text).not.toContain("private-dirty-content");
    expect(text).not.toContain("tail-not-shown");
    const out = await changes(root, tasks, "--repo", "repo", "--diff", "--json");
    expect(out.join("")).not.toContain(RTL);
    expect(out.map((line) => JSON.parse(line))).toMatchObject([
      {
        result: {
          commits: [{ diff: expect.stringContaining(`${ESC}[31mchanged${RTL}\n`), isDiffTruncated: true }],
        },
      },
    ]);
    expect(out.join("").length).toBeLessThan(LARGE);
    expect(await Bun.file(marker).exists()).toBe(false);
  }),
);

test(
  "a shallow and a full copy supply one first-parent diff in either repository order",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const full = `${root}/full`;
    await commit(full, "before\n");
    git(root, "clone", "--no-local", full, "parent");
    await Bun.write(`${full}/${NOTE}`, "after\n");
    git(full, "commit", "-qam", "next");
    const hash = git(full, "rev-parse", "HEAD");
    git(root, "clone", "--no-local", "--depth=1", full, "shallow");
    const tasks = [reportedTask(hash)];
    for (const [first, second] of [
      ["shallow", "full"],
      ["full", "shallow"],
    ] as const) {
      const out = await changes(root, tasks, "--repo", first, "--repo", second, "--diff", "--json");
      expect(out.map((line) => JSON.parse(line))).toMatchObject([
        {
          result: {
            commits: [{ commit: hash, diff: expect.stringContaining("-before\n+after") }],
            stats: { files: 1, insertions: 1, deletions: 1 },
            errors: [],
            omitted: [],
          },
        },
      ]);
    }

    // The parent-only copy can supply missing objects without being credited with this commit.
    const shallow = git(`${root}/shallow`, "rev-parse", "--show-toplevel");
    const out = await changes(root, tasks, "--repo", "shallow", "--repo", "parent", "--json");
    expect(out.map((line) => JSON.parse(line))).toMatchObject([
      {
        result: {
          commits: [{ commit: hash, repos: [shallow] }],
          stats: { files: 1, insertions: 1, deletions: 1 },
          errors: [],
          omitted: [],
        },
      },
    ]);
  }),
);

test(
  "a parent component after a symlink selects the physical repository rather than its lexical namesake",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const other = await commit(`${root}/a/repo`, "wrong\n");
    const repo = `${root}/b/repo`;
    const hash = await commit(repo, "right\n");
    await Bun.write(`${root}/b/child/file`, "");
    await Bun.$`ln -s ../b/child ${root}/a/link`;
    const tasks = [reportedTask(hash), { ...reportedTask(other), id: "other" }];
    const out = await changes(root, tasks, "--repo", "a/link/../repo", "--json");
    expect(out.map((line) => JSON.parse(line))).toMatchObject([
      {
        result: {
          commits: [{ commit: hash, repos: [git(repo, "rev-parse", "--show-toplevel")] }],
          omitted: [{ id: "other", reason: "missing local object" }],
          errors: [],
        },
      },
    ]);
  }),
);

test(
  "a non-UTF-8 text patch stays unavailable rather than expanding into replacement characters",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const bytes = 20_000;
    const invalid = 0xff;
    const hash = await commit(`${root}/repo`, new Uint8Array(bytes).fill(invalid));
    const out = await changes(root, [reportedTask(hash)], "--repo", "repo", "--diff", "--json");
    expect(out.map((line) => JSON.parse(line))).toMatchObject([
      {
        result: {
          commits: [{ commit: hash, diffError: expect.stringContaining("UTF-8") }],
          stats: { files: 1, insertions: 1 },
          omitted: [],
        },
      },
    ]);
    expect(out.join("")).not.toContain('"diff"');
    const text = await changes(root, [reportedTask(hash)], "--repo", "repo", "--diff");
    expect(text.join("\n")).toContain("Diff unavailable");
  }),
);

test(
  "truncation keeps only complete UTF-8 characters within the patch budget",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const hash = await commit(`${root}/repo`, "€".repeat(PATCH_LIMIT));
    const out = await changes(root, [reportedTask(hash)], "--repo", "repo", "--diff", "--json");
    const [change] = JSON.parse(out.join("")).result.commits;
    expect(change.isDiffTruncated).toBe(true);
    expect(change.diff.endsWith("€")).toBe(true);
    expect(new TextEncoder().encode(change.diff).length).toBeLessThanOrEqual(PATCH_LIMIT);
  }),
);
