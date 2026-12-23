import { describe, expect, test } from "bun:test";
import {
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
  test("a detached head gives its short commit, and a malformed one gives nothing", () => {
    expect(headWorkOf(`${COMMIT}\n`)).toBe("ab12ab1");
    expect(headWorkOf("not a head")).toBeUndefined();
  });
});

describe("a linked worktree's git folder and its main repository", () => {
  test("a relative gitdir resolves from the worktree and a bare repository keeps its folder", () => {
    const gitDir = gitdirOf({ dotGit: "gitdir: ../widgets/.git/worktrees/wt\n", folder: "/src/wt" });
    expect(gitDir).toBe("/src/widgets/.git/worktrees/wt");
    expect(repositoryFolderOf("/srv/bare.git")).toBe("/srv/bare.git");
    expect(gitdirOf({ dotGit: "something else", folder: "/src/wt" })).toBeUndefined();
  });
});

describe("the origin remote and the owner/name it gives", () => {
  test("quoted and plain origin URLs resolve to the same owner/name despite other remotes", () => {
    const prefix = [
      "[core]",
      "\turl = not-a-remote",
      '[remote "upstream"]',
      "\turl = git@github.com:other/widgets.git",
      '[remote "origin"]',
    ].join("\n");
    expect(originUrlOf(prefix)).toBeUndefined();
    expect(originUrlOf("[core]\n\tbare = false\n")).toBeUndefined();
    for (const [url, name] of [
      ["git@github.com:acme/widgets.git", "acme/widgets"],
      ["ssh://git@example.com:2222/acme/tools/", "acme/tools"],
      ["https://gitlab.example.com/group/sub/name", "sub/name"],
      ["/srv/git/mirror.git", "git/mirror"],
    ] as const) {
      const quoted = originUrlOf(`${prefix}\n\tURL = "${url}"`);
      expect(quoted).toBe(url);
      expect(originUrlOf(`${prefix}\n\turl = ${url}`)).toBe(quoted);
      expect(ownerNameOf(quoted ?? "")).toBe(name);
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
