import { resolveWorkDir } from "./working-directory.policy.ts";

/**
 * What a folder's git files say, read as git writes them: `HEAD`, the `.git` file of a linked worktree, its
 * `commondir`, and the origin remote in the repository's `config`. No git process is started to read them.
 */

/** A commit name in HEAD: 40 hex digits, or 64 in a SHA-256 repository. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
/** How many digits of a commit git shows by default. */
const SHORT_COMMIT = 7;
const BRANCH_PREFIX = "refs/heads/";
const SYMBOLIC_PREFIX = "ref:";
const GITDIR_LINE = /^gitdir:\s*(?<path>.+?)\s*$/mu;
const SECTION_LINE = /^\s*\[\s*(?<section>[A-Za-z0-9.-]+)(?:\s+"(?<name>(?:[^"\\]|\\.)*)")?\s*\]/u;
const URL_LINE = /^\s*url\s*=\s*(?<url>.*?)\s*$/iu;
const QUOTED = /^"(?<text>.*)"$/u;
/** `scheme://`, as an URL remote starts. */
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u;
/** `[user@]host:path`, the scp form of an SSH remote: a colon before any slash. */
const SCP_FORM = /^[^/:]+:(?<path>.*)$/u;
const GIT_SUFFIX = /\.git$/u;
const DOT_GIT = "/.git";
const TRAILING_SLASHES = /\/+$/u;

function unquoted(value: string): string {
  return QUOTED.exec(value)?.groups?.text ?? value;
}

/** The path part of a remote url: after the host of an URL or of the scp form, or the url itself. */
function remotePathOf(url: string): string {
  const scheme = URL_SCHEME.exec(url);
  if (scheme !== null) {
    const rest = url.slice(scheme[0].length);
    return rest.slice(Math.max(0, rest.indexOf("/")));
  }
  return SCP_FORM.exec(url)?.groups?.path ?? url;
}

/** The work HEAD names: the branch checked out, or the short commit of a detached head, or nothing it names. */
export function headWorkOf(head: string): string | undefined {
  const text = head.trim();
  if (text.startsWith(SYMBOLIC_PREFIX)) {
    const ref = text.slice(SYMBOLIC_PREFIX.length).trim();
    if (ref.startsWith(BRANCH_PREFIX)) {
      return ref.slice(BRANCH_PREFIX.length);
    }
    return ref;
  }
  if (COMMIT.test(text)) {
    return text.slice(0, SHORT_COMMIT);
  }
  return undefined;
}

/** The git folder a `.git` file points to, its path taken from the folder that holds the file. */
export function gitdirOf(input: { readonly dotGit: string; readonly folder: string }): string | undefined {
  const path = GITDIR_LINE.exec(input.dotGit)?.groups?.path;
  if (path === undefined) {
    return undefined;
  }
  return resolveWorkDir({ path, cwd: input.folder });
}

/** The folder `commondir` names, as git reads it: from the linked worktree's own git folder. */
export function commonDirOf(input: { readonly commondir: string; readonly gitDir: string }): string {
  return resolveWorkDir({ path: input.commondir.trim(), cwd: input.gitDir });
}

/**
 * The folder a linked worktree's repository is named by: the main repository's, which holds the common git
 * folder as its `.git`, or the common git folder itself where it is no `.git` (a bare repository).
 */
export function repositoryFolderOf(commonDir: string): string {
  if (commonDir.endsWith(DOT_GIT)) {
    return commonDir.slice(0, -DOT_GIT.length) || "/";
  }
  return commonDir;
}

/** The url of the origin remote in a git config, or nothing where it has none. */
export function originUrlOf(config: string): string | undefined {
  let isOrigin = false;
  for (const line of config.split("\n")) {
    const section = SECTION_LINE.exec(line)?.groups;
    if (section !== undefined) {
      isOrigin = section.section?.toLowerCase() === "remote" && section.name === "origin";
    }
    const url = URL_LINE.exec(line)?.groups?.url;
    if (isOrigin && section === undefined && url !== undefined && url.length > 0) {
      return unquoted(url);
    }
  }
  return undefined;
}

/** `owner/name` of a remote: the last two parts of its path, without `.git`, or nothing where it has fewer. */
export function ownerNameOf(url: string): string | undefined {
  const parts = remotePathOf(url)
    .split("/")
    .filter((part) => part.length > 0);
  const name = parts.pop()?.replace(GIT_SUFFIX, "");
  const owner = parts.pop();
  if (owner === undefined || name === undefined || name.length === 0) {
    return undefined;
  }
  return `${owner}/${name}`;
}

/** A folder as a person reads it: the home folder, and a folder inside it, written from `~`. */
export function homeWritten(input: { readonly folder: string; readonly home: string | undefined }): string {
  const { folder, home } = input;
  if (home === undefined) {
    return folder;
  }
  const base = home.replace(TRAILING_SLASHES, "");
  if (base.length === 0) {
    return folder;
  }
  if (folder === base) {
    return "~";
  }
  if (folder.startsWith(`${base}/`)) {
    return `~${folder.slice(base.length)}`;
  }
  return folder;
}
