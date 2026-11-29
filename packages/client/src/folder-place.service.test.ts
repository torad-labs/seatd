import { describe, expect, test } from "bun:test";
import { folderPlacesOf } from "./folder-place.service.ts";
import type { FileRead, FolderRead, GitFilesPort } from "./git-files.port.ts";

const UNREADABLE = "\u0000unreadable";

/** Folders and files held in memory, as the edge reads them: a file's text, or one that may not be read. */
function filesOf(input: {
  readonly folders: readonly string[];
  readonly files: Readonly<Record<string, string>>;
}): GitFilesPort {
  return {
    folder: (path: string): Promise<FolderRead> => {
      if (input.files[path] === UNREADABLE) {
        return Promise.resolve("unreadable");
      }
      if (input.folders.includes(path)) {
        return Promise.resolve("folder");
      }
      return Promise.resolve("absent");
    },
    read: (path: string): Promise<FileRead> => {
      const text = input.files[path];
      if (text === undefined) {
        return Promise.resolve({ kind: "absent" });
      }
      if (text === UNREADABLE) {
        return Promise.resolve({ kind: "unreadable" });
      }
      return Promise.resolve({ kind: "text", text });
    },
  };
}

const ORIGIN = '[remote "origin"]\n\turl = git@github.com:acme/widgets.git\n';

const WORLD = filesOf({
  folders: [
    "/src/widgets",
    "/src/widgets/packages/core",
    "/src/wt",
    "/tmp/loose",
    "/src/locked",
    "/src/empty/x",
  ],
  files: {
    "/src/widgets/.git/HEAD": "ref: refs/heads/main\n",
    "/src/widgets/.git/config": ORIGIN,
    "/src/wt/.git": "gitdir: /src/widgets/.git/worktrees/wt\n",
    "/src/widgets/.git/worktrees/wt/HEAD": "ref: refs/heads/feature/roster-tree\n",
    "/src/widgets/.git/worktrees/wt/commondir": "../..\n",
    "/src/locked/.git/HEAD": UNREADABLE,
  },
});

describe("where a seat's folder lies, from its git files", () => {
  test("a repository, a folder inside one, and a linked worktree under its main repository", async () => {
    const places = await folderPlacesOf({
      files: WORLD,
      folders: ["/src/widgets", "/src/widgets/packages/core", "/src/wt"],
    });
    const widgets = {
      kind: "repository",
      folder: "/src/widgets",
      origin: "git@github.com:acme/widgets.git",
    } as const;
    expect(places.get("/src/widgets")).toEqual({ ...widgets, checkout: "main" });
    expect(places.get("/src/widgets/packages/core")).toEqual({ ...widgets, checkout: "main" });
    expect(places.get("/src/wt")).toEqual({ ...widgets, checkout: "feature/roster-tree" });
  });

  test("a folder in no repository is outside, and one that is missing or cannot be read is unknown", async () => {
    const places = await folderPlacesOf({
      files: WORLD,
      folders: ["/tmp/loose", "/src/empty/x", "/src/locked", "/gone", "relative/path"],
    });
    expect(places.get("/tmp/loose")).toEqual({ kind: "outside" });
    expect(places.get("/src/empty/x")).toEqual({ kind: "outside" });
    expect(places.get("/src/locked")).toEqual({ kind: "unknown" });
    expect(places.get("/gone")).toEqual({ kind: "unknown" });
    expect(places.get("relative/path")).toEqual({ kind: "unknown" });
  });
});
