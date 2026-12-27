import { commonDirOf, gitdirOf, headWorkOf, originUrlOf, repositoryFolderOf } from "./git-files.policy.ts";
import type { FileRead, GitFilesPort } from "./git-files.port.ts";
import { resolveWorkDir } from "./working-directory.policy.ts";

const ROOT = "/";

/** What a folder holds of git: a git folder and its HEAD, nothing, or what could not be read. */
type GitAt =
  | { readonly kind: "git"; readonly holder: string; readonly gitDir: string; readonly head: string }
  | { readonly kind: "absent" }
  | { readonly kind: "unknown" };

function childOf(folder: string, name: string): string {
  if (folder === ROOT) {
    return `/${name}`;
  }
  return `${folder}/${name}`;
}

function parentOf(folder: string): string {
  return folder.slice(0, folder.lastIndexOf("/")) || ROOT;
}

/** The git a folder holds: a `.git` folder with its HEAD, or a `.git` file naming the git folder elsewhere. */
async function gitAt(files: GitFilesPort, holder: string): Promise<GitAt> {
  const dotGit = childOf(holder, ".git");
  const head = await files.read(childOf(dotGit, "HEAD"));
  if (head.kind === "text") {
    return { kind: "git", holder, gitDir: dotGit, head: head.text };
  }
  if (head.kind === "unreadable") {
    return { kind: "unknown" };
  }
  const pointer = await files.read(dotGit);
  if (pointer.kind === "unreadable") {
    return { kind: "unknown" };
  }
  if (pointer.kind === "absent") {
    return pointer;
  }
  const gitDir = gitdirOf({ dotGit: pointer.text, folder: holder });
  if (gitDir === undefined) {
    return { kind: "absent" };
  }
  const linkedHead = await files.read(childOf(gitDir, "HEAD"));
  if (linkedHead.kind !== "text") {
    return { kind: "unknown" };
  }
  return { kind: "git", holder, gitDir, head: linkedHead.text };
}

/** The repository a folder's git belongs to: a linked worktree's `commondir` leads to its main repository. */
async function repositoryOf(
  files: GitFilesPort,
  git: Extract<GitAt, { kind: "git" }>,
): Promise<WorkingFolder> {
  const commondir: FileRead = await files.read(childOf(git.gitDir, "commondir"));
  let folder = git.holder;
  let commonDir = git.gitDir;
  if (commondir.kind === "text") {
    commonDir = commonDirOf({ commondir: commondir.text, gitDir: git.gitDir });
    folder = repositoryFolderOf(commonDir);
  }
  const config = await files.read(childOf(commonDir, "config"));
  if (commondir.kind === "unreadable" || config.kind === "unreadable") {
    return { kind: "unknown" };
  }
  let origin: string | undefined;
  if (config.kind === "text") {
    origin = originUrlOf(config.text);
  }
  return { kind: "repository", folder, origin, checkout: headWorkOf(git.head) };
}

/** Where a folder lies: in the repository whose git it or the nearest folder above it holds, or in none. */
async function placeFrom(files: GitFilesPort, holder: string): Promise<WorkingFolder> {
  const git = await gitAt(files, holder);
  if (git.kind === "git") {
    return await repositoryOf(files, git);
  }
  if (git.kind === "unknown") {
    return git;
  }
  if (holder === ROOT) {
    return { kind: "outside" };
  }
  return await placeFrom(files, parentOf(holder));
}

/** Where one seat's folder lies, or unknown where the folder is not there to be read. */
async function placeOf(files: GitFilesPort, workDir: string): Promise<WorkingFolder> {
  if (!workDir.startsWith(ROOT) || (await files.folder(workDir)) !== "folder") {
    return { kind: "unknown" };
  }
  return await placeFrom(files, resolveWorkDir({ path: workDir, cwd: ROOT }));
}

/**
 * Where a seat's folder lies, read from the git files in it and in the folders above it: in a repository,
 * with the remote it came from and what its HEAD has checked out; in none; or unknown, when a folder or a
 * file on the way could not be read.
 */
export type WorkingFolder =
  | {
      readonly kind: "repository";
      /** The repository's own folder: the main repository's, for a linked worktree. */
      readonly folder: string;
      readonly origin: string | undefined;
      /** The branch, or the short commit of a detached head; nothing where HEAD names neither. */
      readonly checkout: string | undefined;
    }
  | { readonly kind: "outside" }
  | { readonly kind: "unknown" };

/** Where each of the folders lies, each folder read once however many seats work in it, all at once. */
export async function workingFoldersOf(input: {
  readonly files: GitFilesPort;
  readonly folders: readonly string[];
}): Promise<ReadonlyMap<string, WorkingFolder>> {
  const folders = [...new Set(input.folders)];
  const places = await Promise.all(folders.map((folder) => placeOf(input.files, folder)));
  return new Map(
    folders.map((folder, index): [string, WorkingFolder] => [folder, places[index] ?? { kind: "unknown" }]),
  );
}
