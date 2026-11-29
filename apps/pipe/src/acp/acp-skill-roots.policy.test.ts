import { expect, test } from "bun:test";
import type { SkillTrust } from "./acp-skill-roots.policy.ts";
import {
  absolutePathOf,
  ancestorDirsOf,
  commandDirsOf,
  commandUnaccountedFileOf,
  namedDirOf,
  ownSkillDirsOf,
  projectSkillDirsOf,
  skillTrustOf,
  workspaceDirsOf,
} from "./acp-skill-roots.policy.ts";

/*
 * Behavior tests for where Claude skills and commands live, as path text: the ancestor walk, the git-root and home
 * stops that bound its workspace part, the precedence order of the folders searched, which project each workspace
 * folder belongs to, and the path the startup index may name a skill by.
 */

test("ancestors walk up to the filesystem root, nearest first", () => {
  expect(ancestorDirsOf("/a/b/c")).toEqual(["/a/b/c", "/a/b", "/a", "/"]);
  expect(ancestorDirsOf("/")).toEqual(["/"]);
});

test("the workspace walk stops at the first repository root and never includes home", () => {
  expect(
    workspaceDirsOf({
      ancestors: ["/repo/work", "/repo", "/"],
      gitRoots: new Set(["/repo"]),
      homeDir: undefined,
    }),
  ).toEqual(["/repo/work", "/repo"]);
  expect(
    workspaceDirsOf({
      ancestors: ["/home/user/proj", "/home/user", "/home", "/"],
      gitRoots: new Set(),
      homeDir: "/home/user",
    }),
  ).toEqual(["/home/user/proj"]);
  expect(
    workspaceDirsOf({
      ancestors: ["/home/user", "/home", "/"],
      gitRoots: new Set(["/home/user"]),
      homeDir: "/home/user",
    }),
  ).toEqual([]);
  // A repository root above home is unreachable: the walk ends where home begins.
  expect(
    workspaceDirsOf({
      ancestors: ["/home/user/proj", "/home/user", "/home", "/"],
      gitRoots: new Set(["/"]),
      homeDir: "/home/user",
    }),
  ).toEqual(["/home/user/proj"]);
});

test("the person's skill folders are their own, and a workspace folder's belong to its repository", () => {
  const workspace = ["/repo/work", "/repo"];
  expect(ownSkillDirsOf({ configDir: "/cfg", homeDir: "/home/user" })).toEqual([
    "/cfg/skills",
    "/home/user/.agents/skills",
  ]);
  expect(projectSkillDirsOf({ workspace, gitRoots: new Set(["/repo"]) })).toEqual([
    { path: "/repo/work/.claude/skills", project: "/repo" },
    { path: "/repo/work/.agents/skills", project: "/repo" },
    { path: "/repo/.claude/skills", project: "/repo" },
    { path: "/repo/.agents/skills", project: "/repo" },
  ]);
  expect(ownSkillDirsOf({ configDir: undefined, homeDir: undefined })).toEqual([]);
  expect(projectSkillDirsOf({ workspace: [], gitRoots: new Set() })).toEqual([]);
});

test("outside a repository each workspace folder is the project of the skills it holds", () => {
  expect(projectSkillDirsOf({ workspace: ["/a/b", "/a"], gitRoots: new Set() })).toEqual([
    { path: "/a/b/.claude/skills", project: "/a/b" },
    { path: "/a/b/.agents/skills", project: "/a/b" },
    { path: "/a/.claude/skills", project: "/a" },
    { path: "/a/.agents/skills", project: "/a" },
  ]);
});

test("command folders follow the workspace (with each project's boundary), then the config folder", () => {
  expect(
    commandDirsOf({ workspace: ["/repo/work", "/repo"], gitRoots: new Set(["/repo"]), configDir: "/cfg" }),
  ).toEqual([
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

test("a skill in the person's own folder is named where they put it, and is never unaccounted for", () => {
  const own = { path: "/home/user/.claude/skills", project: undefined };
  expect(
    skillTrustOf({
      root: own,
      entryName: "stand-up",
      folder: "/opt/toolkit/stand-up",
      file: "/opt/toolkit/stand-up/SKILL.md",
    }),
  ).toEqual({
    indexPath: "/home/user/.claude/skills/stand-up/SKILL.md",
    unaccountedFile: undefined,
  });
});

test("a project's skill is named only when its real folder and file lie inside the project", () => {
  const root = { path: "/repo/work/.claude/skills", project: "/repo" };
  const trustOf = (entryName: string, folder: string, file: string): SkillTrust =>
    skillTrustOf({ root, entryName, folder, file });
  // Named where the project declared it, so no folder name the project chose reaches agy's system prompt.
  expect(trustOf("shared", "/repo/tools/shared", "/repo/tools/shared/SKILL.md")).toEqual({
    indexPath: "/repo/work/.claude/skills/shared/SKILL.md",
    unaccountedFile: undefined,
  });
  expect(trustOf("escape", "/private/escape", "/private/escape/SKILL.md")).toEqual({
    indexPath: undefined,
    unaccountedFile: "/private/escape/SKILL.md",
  });
  const leaf = "/repo/work/.claude/skills/leaf";
  expect(trustOf("leaf", leaf, "/private/leaf/SKILL.md")).toEqual({
    indexPath: undefined,
    unaccountedFile: "/private/leaf/SKILL.md",
  });
  // A skill folder outside the project is refused even if its SKILL.md links back inside: its base directory escapes.
  expect(trustOf("outside-dir", "/private/dir", "/repo/tools/SKILL.md")).toEqual({
    indexPath: undefined,
    unaccountedFile: "/private/dir",
  });
  // A folder whose name only begins like the project's is not inside it.
  expect(trustOf("x", "/repo-private/x", "/repo-private/x/SKILL.md")).toEqual({
    indexPath: undefined,
    unaccountedFile: "/repo-private/x/SKILL.md",
  });
});

test("a project's command is unaccounted when its real file lies outside the project; the person's own is not", () => {
  const project = { path: "/repo/work/.claude/commands", project: "/repo" };
  const own = { path: "/cfg/commands", project: undefined };
  expect(commandUnaccountedFileOf({ root: project, file: "/repo/docs/run.md" })).toBeUndefined();
  expect(commandUnaccountedFileOf({ root: project, file: "/private/secret.md" })).toBe("/private/secret.md");
  expect(commandUnaccountedFileOf({ root: project, file: "/repo-private/x.md" })).toBe("/repo-private/x.md");
  expect(commandUnaccountedFileOf({ root: own, file: "/opt/toolkit/run.md" })).toBeUndefined();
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
