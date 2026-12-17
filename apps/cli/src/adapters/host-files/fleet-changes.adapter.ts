import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { commonDirOf, gitdirOf } from "@seatd/client/git-files-policy";
import { writePrivateFile } from "@seatd/host/files/private-file";
import { startGit } from "../../commands/fleet-review.adapter.ts";

const MAX_DIFF_BYTES = 32_768;
/** The scratch reader's own files, read only by the git it starts as this user. */
const OWNER_ONLY = 0o600;
const MAX_LIST_BYTES = 131_072;
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SHA1_DIGITS = 40;
const SHA256_DIGITS = 64;
const NUMSTAT = /^(?<added>\d+|-)\t(?<removed>\d+|-)\t(?<path>.+)$/su;
const DIFF = [
  "diff-tree",
  "--root",
  "-r",
  "--diff-merges=first-parent",
  "--no-commit-id",
  "--no-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
];

async function readGit(
  repo: string,
  words: readonly string[],
  limit: number,
): Promise<{ bytes: Uint8Array; isTruncated: boolean }> {
  const child = startGit(repo, words);
  const bytes = new Uint8Array(limit);
  let used = 0;
  let isTruncated = false;
  for await (const chunk of child.stdout) {
    const remaining = limit - used;
    bytes.set(chunk.subarray(0, remaining), used);
    if (chunk.length > remaining) {
      isTruncated = true;
      used = limit;
      child.kill();
      break;
    }
    used += chunk.length;
  }
  const code = await child.exited;
  if (!isTruncated && code !== 0) {
    throw new Error(`git ${words[0]} failed; check the local repository and objects`);
  }
  return { bytes: bytes.subarray(0, used), isTruncated };
}

async function listing(repo: string, words: readonly string[]): Promise<string> {
  const result = await readGit(repo, words, MAX_LIST_BYTES);
  if (result.isTruncated) {
    throw new Error("Git listing exceeds 128 KiB");
  }
  // A replacement character in a path would conflate distinct files.
  return new TextDecoder("utf-8", { fatal: true }).decode(result.bytes);
}

function commonFolder(repo: string): string {
  const dotGit = `${repo}/.git`;
  const marker = statSync(dotGit);
  let gitDir: string | undefined = dotGit;
  if (marker.isFile()) {
    gitDir = gitdirOf({ folder: repo, dotGit: readFileSync(dotGit, "utf8") });
  }
  if (gitDir === undefined || !statSync(`${gitDir}/HEAD`).isFile()) {
    throw new Error("expected a Git worktree root");
  }
  const pointer = `${gitDir}/commondir`;
  let folder = gitDir;
  if (statSync(pointer, { throwIfNoEntry: false })?.isFile() === true) {
    folder = commonDirOf({ gitDir, commondir: readFileSync(pointer, "utf8") });
  }
  if (!(statSync(`${folder}/objects`).isDirectory() && statSync(`${folder}/config`).isFile())) {
    throw new Error("expected a local Git object store");
  }
  return realpathSync(folder);
}

/**
 * Writes a file of the scratch reader this call just made; throws when it cannot. A temporary of it that could not be
 * removed is said once, as every caller of the one whole-file write says it.
 */
function writeNew(path: string, text: string): void {
  const written = writePrivateFile(path, new TextEncoder().encode(text), {
    mode: OWNER_ONLY,
    unique: crypto.randomUUID(),
  });
  if (!written.ok) {
    throw written.error.cause;
  }
  if (written.value.leftover !== undefined) {
    process.stderr.write(`seatd: ${path} is written, but its temporary is left: ${written.value.leftover}\n`);
  }
}

// Only the object store is shared. No caller refs, index, grafts, attributes, hooks,
// remotes or diff configuration participate.
function newReader(parent: string): string {
  const root = mkdtempSync(`${parent}/reader-`);
  const dir = `${root}/.git`;
  mkdirSync(`${dir}/refs`, { recursive: true });
  writeNew(`${dir}/HEAD`, "ref: refs/heads/unused\n");
  return root;
}

function configureSha256(root: string): void {
  const config = ["[core]", "repositoryFormatVersion = 1", "[extensions]", "objectFormat = sha256", ""];
  writeNew(`${root}/.git/config`, config.join("\n"));
}

// Read only the format, without includes.
async function objectReader(
  folder: string,
  root: string,
): Promise<typeof SHA1_DIGITS | typeof SHA256_DIGITS> {
  symlinkSync(`${folder}/objects`, `${root}/.git/objects`);
  const format = await listing(root, [
    "config",
    "--no-includes",
    "--file",
    `${folder}/config`,
    "--default",
    "sha1",
    "--get",
    "extensions.objectFormat",
  ]);
  const algorithm = format.trim().toLowerCase();
  if (algorithm === "sha256") {
    configureSha256(root);
    return SHA256_DIGITS;
  }
  if (algorithm !== "sha1") {
    throw new Error("unsupported Git object format");
  }
  return SHA1_DIGITS;
}

function summary(rows: string): {
  files: string[];
  stats: { files: number; insertions: number; deletions: number; binaryFiles: number };
} {
  const files: string[] = [];
  let insertions = 0;
  let deletions = 0;
  let binaryFiles = 0;
  for (const row of rows.split("\0").filter((entry) => entry !== "")) {
    const fields = NUMSTAT.exec(row)?.groups;
    if (fields?.path === undefined) {
      throw new Error("cannot read Git file statistics");
    }
    files.push(fields.path);
    if (fields.added === "-") {
      binaryFiles += 1;
    } else {
      insertions += Number(fields.added);
      deletions += Number(fields.removed);
    }
  }
  return { files, stats: { files: files.length, insertions, deletions, binaryFiles } };
}

type Inspection = ReturnType<typeof summary> & {
  readonly diff?: string;
  readonly isDiffTruncated?: boolean;
  readonly diffError?: string;
};

// Let the filesystem follow symlinks before walking a parent component.
export function worktreeRoot(path: string, cwd: string): string {
  if (path.startsWith("/")) {
    return realpathSync.native(path);
  }
  return realpathSync.native(`${cwd}/${path}`);
}

export class FleetObjects implements Disposable {
  private readonly root = mkdtempSync("/tmp/seatd-changes-");
  private readonly stores = new Map<string, readonly string[]>();
  private readonly readers = new Map<number, string>();

  [Symbol.dispose](): void {
    rmSync(this.root, { recursive: true, force: true });
  }

  // Discover IDs per store for attribution, then inspect through a union per object
  // format. Only our generated paths, never caller filenames, enter the line-based file.
  private include(root: string, digits: number): void {
    let union = this.readers.get(digits);
    if (union === undefined) {
      union = newReader(this.root);
      mkdirSync(`${union}/.git/objects/info`, { recursive: true });
      if (digits === SHA256_DIGITS) {
        configureSha256(union);
      }
      this.readers.set(digits, union);
    }
    appendFileSync(`${union}/.git/objects/info/alternates`, `${root}/.git/objects\n`);
  }

  async matches(repo: string, prefixes: readonly string[]): Promise<readonly string[]> {
    const folder = commonFolder(repo);
    if (prefixes.length === 0) {
      return [];
    }
    const known = this.stores.get(folder);
    if (known !== undefined) {
      return known;
    }
    const root = newReader(this.root);
    const digits = await objectReader(folder, root);
    const queries = prefixes.filter((id) => id.length <= digits).map((id) => `--disambiguate=${id}`);
    const rows = await listing(root, ["rev-parse", ...queries]);
    const ids = [...new Set(rows.split("\n").filter((id) => OBJECT_ID.test(id)))];
    this.include(root, digits);
    this.stores.set(folder, ids);
    return ids;
  }

  async inspect(commit: string, shouldDiff: boolean): Promise<Inspection> {
    const root = this.readers.get(commit.length);
    if (root === undefined || (await listing(root, ["cat-file", "-t", commit])).trim() !== "commit") {
      throw new Error("not a commit");
    }
    const result = summary(await listing(root, [...DIFF, "--numstat", "-z", commit, "--"]));
    if (!shouldDiff) {
      return result;
    }
    const patch = await readGit(root, [...DIFF, "--patch", commit, "--"], MAX_DIFF_BYTES);
    // A cut may split the last character. Leave only that unfinished sequence in
    // the decoder; never expand malformed bytes into replacement characters.
    const decoder = new TextDecoder("utf-8", { fatal: true });
    try {
      const diff = decoder.decode(patch.bytes, { stream: patch.isTruncated });
      return { ...result, diff, isDiffTruncated: patch.isTruncated };
    } catch (error) {
      if (!(error instanceof TypeError)) {
        throw error;
      }
      return { ...result, diffError: "Git patch is not valid UTF-8" };
    }
  }
}
