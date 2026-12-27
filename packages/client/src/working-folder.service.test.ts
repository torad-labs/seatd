import { describe, expect, test } from "bun:test";
import type { FileRead, FolderRead, GitFilesPort } from "./git-files.port.ts";
import { workingFoldersOf } from "./working-folder.service.ts";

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

const WORLD = filesOf({
  folders: ["/tmp/loose", "/src/locked", "/src/app/nested", "/src/wt", "/src/gone"],
  files: {
    "/src/locked/.git/HEAD": UNREADABLE,
    "/src/app/.git/HEAD": "ref: refs/heads/main\n",
    "/src/app/.git/config": '[remote "origin"]\nurl = git@example.org:team/app.git\n',
    "/src/wt/.git": "gitdir: ../app/.git/worktrees/wt\n",
    "/src/app/.git/worktrees/wt/HEAD": "ref: refs/heads/feature/x\n",
    "/src/app/.git/worktrees/wt/commondir": "../..\n",
    "/src/gone/.git": "gitdir: ../app/.git/worktrees/gone\n",
  },
});

describe("where a seat's folder lies, from its git files", () => {
  test("a mixed lookup distinguishes shared checkouts, outside folders and inaccessible repositories", async () => {
    const places = await workingFoldersOf({
      files: WORLD,
      folders: [
        "/src/app/nested",
        "/src/wt",
        "/src/gone",
        "/tmp/loose",
        "/src/locked",
        "/gone",
        "relative/path",
      ],
    });
    const repo = { kind: "repository", folder: "/src/app", origin: "git@example.org:team/app.git" } as const;
    expect(places.get("/src/app/nested")).toEqual({ ...repo, checkout: "main" });
    expect(places.get("/src/wt")).toEqual({ ...repo, checkout: "feature/x" });
    expect(places.get("/src/gone")).toEqual({ kind: "unknown" });
    expect(places.get("/tmp/loose")).toEqual({ kind: "outside" });
    expect(places.get("/src/locked")).toEqual({ kind: "unknown" });
    expect(places.get("/gone")).toEqual({ kind: "unknown" });
    expect(places.get("relative/path")).toEqual({ kind: "unknown" });
  });
});
