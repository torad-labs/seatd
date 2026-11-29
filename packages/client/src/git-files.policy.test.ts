import { describe, expect, test } from "bun:test";
import {
  commonDirOf,
  gitdirOf,
  headWorkOf,
  homeWritten,
  originUrlOf,
  ownerNameOf,
  repositoryFolderOf,
} from "./git-files.policy.ts";

/** A commit name of 40 hex digits, as a detached HEAD holds it. */
const COMMIT = "ab12".repeat(10);

describe("what HEAD has checked out", () => {
  test("a branch by its name, a detached head by its short commit, and nothing for what is neither", () => {
    expect(headWorkOf("ref: refs/heads/feature/roster-tree\n")).toBe("feature/roster-tree");
    expect(headWorkOf(`${COMMIT}\n`)).toBe("ab12ab1");
    expect(headWorkOf("not a head")).toBeUndefined();
  });
});

describe("a linked worktree's git folder and its main repository", () => {
  test("the .git file's gitdir and the commondir are read from where git reads them", () => {
    const gitDir = gitdirOf({ dotGit: "gitdir: ../widgets/.git/worktrees/wt\n", folder: "/src/wt" });
    expect(gitDir).toBe("/src/widgets/.git/worktrees/wt");
    const commonDir = commonDirOf({ commondir: "../..\n", gitDir: gitDir ?? "" });
    expect(commonDir).toBe("/src/widgets/.git");
    expect(repositoryFolderOf(commonDir)).toBe("/src/widgets");
    expect(repositoryFolderOf("/srv/bare.git")).toBe("/srv/bare.git");
    expect(gitdirOf({ dotGit: "something else", folder: "/src/wt" })).toBeUndefined();
  });
});

describe("the origin remote and the owner/name it gives", () => {
  test("the url of the origin section only, quoted or not", () => {
    const config = [
      "[core]",
      "\turl = not-a-remote",
      '[remote "upstream"]',
      "\turl = git@github.com:other/widgets.git",
      '[remote "origin"]',
      '\tURL = "git@github.com:acme/widgets.git"',
    ].join("\n");
    expect(originUrlOf(config)).toBe("git@github.com:acme/widgets.git");
    expect(originUrlOf("[core]\n\tbare = false\n")).toBeUndefined();
  });

  test("SSH, scp-like, HTTPS and local remotes name their last two path parts, without .git", () => {
    for (const [url, name] of [
      ["git@github.com:acme/widgets.git", "acme/widgets"],
      ["https://github.com/acme/gadgets.git", "acme/gadgets"],
      ["ssh://git@example.com:2222/acme/tools/", "acme/tools"],
      ["https://gitlab.example.com/group/sub/name", "sub/name"],
      ["/srv/git/mirror.git", "git/mirror"],
    ] as const) {
      expect(ownerNameOf(url)).toBe(name);
    }
    expect(ownerNameOf("https://example.com/only")).toBeUndefined();
  });
});

test("a folder in the home folder is written from ~, and any other as it is", () => {
  expect(homeWritten({ folder: "/home/u/repos/plain", home: "/home/u/" })).toBe("~/repos/plain");
  expect(homeWritten({ folder: "/home/u", home: "/home/u" })).toBe("~");
  expect(homeWritten({ folder: "/home/user2/x", home: "/home/u" })).toBe("/home/user2/x");
  expect(homeWritten({ folder: "/tmp/x", home: undefined })).toBe("/tmp/x");
  expect(homeWritten({ folder: "/tmp/x", home: "/" })).toBe("/tmp/x");
});
