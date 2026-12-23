import { expect, test } from "bun:test";
import {
  absolutePathOf,
  ancestorDirsOf,
  commandDirsOf,
  namedDirOf,
  workspaceDirsOf,
} from "./acp-skill-roots.policy.ts";

test("the workspace walk never includes home, even if a repository reaches it", () => {
  expect(
    workspaceDirsOf({
      ancestors: ancestorDirsOf("/home/user"),
      gitRoots: new Set(["/home/user"]),
      homeDir: "/home/user",
    }),
  ).toEqual([]);
  // A repository root above home is unreachable: the walk ends where home begins.
  expect(
    workspaceDirsOf({
      ancestors: ancestorDirsOf("/home/user/proj"),
      gitRoots: new Set(["/"]),
      homeDir: "/home/user",
    }),
  ).toEqual(["/home/user/proj"]);
});

test("command folders follow the workspace (with each project's boundary), then the config folder", () => {
  const gitRoots = new Set(["/repo"]);
  const workspace = workspaceDirsOf({
    ancestors: ancestorDirsOf("/repo/work"),
    gitRoots,
    homeDir: undefined,
  });
  expect(commandDirsOf({ workspace, gitRoots, configDir: "/cfg" })).toEqual([
    { path: "/repo/work/.claude/commands", project: "/repo" },
    { path: "/repo/.claude/commands", project: "/repo" },
    { path: "/cfg/commands", project: undefined },
  ]);
  expect(commandDirsOf({ workspace: ["/a/b", "/a"], gitRoots: new Set(), configDir: undefined })).toEqual([
    { path: "/a/b/.claude/commands", project: "/a/b" },
    { path: "/a/.claude/commands", project: "/a" },
  ]);
  expect(commandDirsOf({ workspace: [], gitRoots: new Set(), configDir: undefined })).toEqual([]);
});

test("a configured folder keeps its text as written, and a blank or relative one names nothing", () => {
  expect(namedDirOf(undefined)).toBeUndefined();
  expect(namedDirOf("")).toBeUndefined();
  expect(namedDirOf("  ")).toBeUndefined();
  expect(namedDirOf("/x ")).toBe("/x ");
  // A relative value (including one starting with whitespace) would be read against the session's folder,
  // where a project could hold it.
  expect(namedDirOf(" /x ")).toBeUndefined();
  expect(namedDirOf("cfg")).toBeUndefined();
  expect(namedDirOf("./cfg")).toBeUndefined();
  expect(namedDirOf("../cfg")).toBeUndefined();
});

test("a path is made absolute against a base, free of dot segments", () => {
  expect(absolutePathOf("a/../b", "/base")).toBe("/base/b");
  expect(absolutePathOf("/x/./y", "/base")).toBe("/x/y");
  expect(absolutePathOf("..", "/")).toBe("/");
  expect(absolutePathOf("/a//b/", "/base")).toBe("/a/b");
});
