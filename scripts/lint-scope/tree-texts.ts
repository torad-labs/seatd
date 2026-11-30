// The texts of a tree's files, as they are on disk and as a commit holds them, and the git that reads its repository.

import { withVariable } from "../environment.ts";
import { printedLine, programRun } from "../program-run.ts";

const LINE_FEED = 10;
/**
 * The two variables of git's own list that carry config, set by `git -c` or `--config-env`. git keeps them when it
 * runs a submodule's git, so the scope's git reads the config the check's own git is given.
 */
const CONFIG_VARIABLES: ReadonlySet<string> = new Set(["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"]);

/**
 * Why a read or a stat finds no file: nothing at the path, a folder there, as a symbolic link to one leaves, a
 * symbolic link that loops, or a path that runs through something that is no folder.
 */
const NO_FILE_CODES: ReadonlySet<unknown> = new Set(["ENOENT", "EISDIR", "ELOOP", "ENOTDIR"]);

/** Whether `failure` says there is no file at the path, rather than that the file could not be read. */
const isNoFile = (failure: unknown): boolean =>
  failure instanceof Error && "code" in failure && NO_FILE_CODES.has(failure.code);

/**
 * The text of the file at `path`, or "" when there is none. A path whose stat, `isFile`, found no regular file, as a
 * FIFO or a socket, is read as "", since reading a FIFO waits for a writer and a socket cannot be read as a file. The
 * read itself still says when the file is gone, so a file another seat deletes after the stat is no failure.
 */
async function textOf(path: string, isFile: boolean): Promise<string> {
  if (!isFile) {
    return "";
  }
  try {
    return await Bun.file(path).text();
  } catch (failure) {
    if (isNoFile(failure)) {
      return "";
    }
    throw failure;
  }
}

/**
 * Whether a regular file is at `path`, which a symbolic link is when it reaches one. Only its stat is read, so a
 * socket, a FIFO or a file this process may not read is no failure and never blocks, and a large file is not read.
 */
async function isFileAt(path: string): Promise<boolean> {
  try {
    return (await Bun.file(path).stat()).isFile();
  } catch (failure) {
    if (isNoFile(failure)) {
      return false;
    }
    throw failure;
  }
}

/** `path` as git names it from the folder `root`, where it ran: relative to that folder, unless it lies elsewhere. */
function fromRoot(root: string, path: string): string {
  if (path.startsWith("/")) {
    return path;
  }
  return `${root}/${path}`;
}

/** Reads each path once, however many steps ask for it, by `read`. */
function onceEach<T>(read: (path: string) => Promise<T>): (path: string) => Promise<T> {
  const known = new Map<string, Promise<T>>();
  return (path: string): Promise<T> => {
    const reading = known.get(path) ?? read(path);
    known.set(path, reading);
    return reading;
  };
}

/**
 * Decodes git's names, failing on bytes that are not UTF-8 rather than replacing them, and keeping a byte order mark
 * that begins the first name, which a decoder drops by default. The option names are the web platform's, so they are
 * entries.
 */
const NAME_DECODER = new TextDecoder(
  "utf-8",
  Object.fromEntries([
    ["fatal", true],
    ["ignoreBOM", true],
  ]),
);

/** What one git run printed on its output, and whether it succeeded. */
interface GitRun {
  readonly hasSucceeded: boolean;
  readonly out: Uint8Array;
}

/**
 * This process's environment without the variables git drops when it runs a submodule's git: those
 * `git rev-parse --local-env-vars` lists, which point git at another repository, index or object store, but for its
 * config. git sets some for a hook it runs, as GIT_INDEX_FILE for a commit by path. Its other variables, such as
 * GIT_CONFIG_GLOBAL, stay. Undefined when git cannot list them.
 */
function rootGitEnv(): Record<string, string | undefined> | undefined {
  const listed = programRun(["git", "rev-parse", "--local-env-vars"], { cwd: process.cwd(), env: Bun.env });
  if (!listed.hasSucceeded) {
    return undefined;
  }
  const dropped = new Set(
    new TextDecoder()
      .decode(listed.out)
      .split("\n")
      .filter((name) => name !== "" && !CONFIG_VARIABLES.has(name)),
  );
  return Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !dropped.has(name)));
}

/** What one git run reads beside its arguments. */
interface GitOptions {
  /** What it reads on its standard input, nothing when not given. */
  readonly input?: string;
  /** The index it reads and writes in place of the repository's own, as GIT_INDEX_FILE names one. */
  readonly indexFile?: string;
}

/** What runs on a copy of the index, and the folder the copy is made in. */
interface IndexCopyUse<T> {
  /** The folder the copy goes in, whose path is whole. */
  readonly folder: string;
  use(indexFile: string): T | Promise<T>;
}

/** A listing git prints with `-z`, what its run reads beside, and why its list is unknown when git fails. */
interface Listing extends GitOptions {
  readonly args: readonly string[];
  readonly failure: string;
}

/** git run on the repository at one folder. */
export interface RootGit {
  /** The repository's folder, with no slash at its end. */
  readonly root: string;
  /** Runs git with `args`, reading what `options` gives. */
  run(args: readonly string[], options?: GitOptions): GitRun;
}

/**
 * git run on the repository at `root`, whatever the environment points git at. Undefined when git cannot run, or
 * cannot list the variables it drops.
 */
export function rootGit(root: string): RootGit | undefined {
  const env = rootGitEnv();
  if (env === undefined) {
    return undefined;
  }
  return {
    root,
    run: (args: readonly string[], { input = "", indexFile }: GitOptions = {}): GitRun => {
      if (indexFile === undefined) {
        return programRun(["git", ...args], { cwd: root, env, input });
      }
      return programRun(["git", ...args], {
        cwd: root,
        env: withVariable(env, ["GIT_INDEX_FILE", indexFile]),
        input,
      });
    },
  };
}

/**
 * Runs `use` on a copy of the repository's index, made in `folder`, and removes the copy after. Porcelain git, as
 * `git diff`, refreshes the stat data of the index it reads and writes it back, taking `index.lock`. In the shared
 * checkout that would rewrite the index under seats that stage, and fail a commit that takes the lock at that moment.
 * On a copy it writes only the copy. A repository with no index yet gives a path that holds none, which git reads as
 * the same empty index. Undefined when git cannot name the index or it cannot be copied.
 */
export async function withIndexCopy<T>(
  git: RootGit,
  { folder, use }: IndexCopyUse<T>,
): Promise<T | undefined> {
  const named = git.run(["rev-parse", "--git-path", "index"]);
  if (!named.hasSucceeded) {
    return undefined;
  }
  const index = fromRoot(git.root, printedLine(named));
  const copy = `${folder}/seatd-index-${crypto.randomUUID()}`;
  try {
    // `cp -p` keeps the index's own mtime. git trusts an entry's stat only when the index was written after the
    // entry's second, and reads the file otherwise, since a change made in that second can leave its stat as it
    // was. A copy written now would look later than every entry, so git would trust their stat and miss that change.
    // cp runs as every program the scope starts does, so one that cannot start is a copy not made, never a throw.
    const isCopied =
      !(await Bun.file(index).exists()) ||
      programRun(["cp", "-p", "--", index, copy], { cwd: git.root, env: Bun.env }).hasSucceeded;
    if (!isCopied) {
      return undefined;
    }
    // Awaited here, so the copy stays until a `use` that reads it later is done with it.
    return await use(copy);
  } finally {
    await Bun.file(copy)
      .delete()
      .catch((failure: unknown) => {
        if (!isNoFile(failure)) {
          throw failure;
        }
      });
  }
}

/** The names a git listing printed, or why they are unknown. */
export type Listed = { readonly names: string[] } | { readonly why: string };

/**
 * The names git prints for `args` with `-z`, each whole whatever it holds, since git C-quotes a name with `"` or
 * `\\` otherwise. A failed run leaves the list unknown rather than empty. So does a name that is not UTF-8: a
 * script's string cannot spell it, so neither a read nor a tool's argument would reach that file.
 */
export function namesFrom(git: RootGit, { args, failure, ...options }: Listing): Listed {
  const run = git.run(args, options);
  if (!run.hasSucceeded) {
    return { why: failure };
  }
  try {
    const names = NAME_DECODER.decode(run.out).split("\0");
    return { names: names.filter((name) => name !== "") };
  } catch (error) {
    if (error instanceof TypeError) {
      return {
        why: "git named a file in bytes that are not UTF-8, which no path a script hands on can spell",
      };
    }
    throw error;
  }
}

/** A file's object, as a commit's tree lists it. */
export interface FileObject {
  readonly path: string;
  readonly oid: string;
}

/** The text of each file's object, read by one `git cat-file --batch`, or undefined when git cannot read one. */
export function objectTexts(git: RootGit, files: readonly FileObject[]): Map<string, string> | undefined {
  const texts = new Map<string, string>();
  if (files.length === 0) {
    return texts;
  }
  const run = git.run(["cat-file", "--batch"], { input: files.map((file) => `${file.oid}\n`).join("") });
  if (!run.hasSucceeded) {
    return undefined;
  }
  const { out } = run;
  const decoder = new TextDecoder();
  let offset = 0;
  for (const file of files) {
    // Each object answers "<oid> blob <size>", a line feed, its bytes and a line feed. An object git cannot
    // read answers "<oid> missing" instead, which is a short answer here, since the tree named it.
    const headerEnd = out.indexOf(LINE_FEED, offset);
    const header = decoder.decode(out.subarray(offset, Math.max(headerEnd, offset)));
    const size = Number(header.slice(header.lastIndexOf(" ") + 1));
    const isWhole = header === `${file.oid} blob ${size}` && out.length >= headerEnd + 1 + size;
    if (headerEnd < 0 || !isWhole) {
      return undefined;
    }
    texts.set(file.path, decoder.decode(out.subarray(headerEnd + 1, headerEnd + 1 + size)));
    offset = headerEnd + 1 + size + 1;
  }
  return texts;
}

/** The folder `path` sits in, or "" for a bare name. */
export function folderOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf("/"), 0));
}

/** `path` without the slash it may end in, as `new URL("..", import.meta.url)` leaves one. */
export function withoutTrailingSlash(path: string): string {
  if (path.endsWith("/")) {
    return path.slice(0, -1);
  }
  return path;
}

/** A tree's files as they are on disk, each read once however many steps ask for it. */
export interface TreeTexts {
  /** The tree's folder, with no slash at its end, whatever the caller passed. */
  readonly root: string;
  /** The text of the file at `path`, relative to the root, or "" when there is none. */
  text(path: string): Promise<string>;
  /** Whether a regular file is at `path`, relative to the root: a symbolic link counts only when it reaches one. */
  holdsFile(path: string): Promise<boolean>;
}

export function treeTexts(folder: string): TreeTexts {
  const root = withoutTrailingSlash(folder);
  // One stat a path, which a read of its text and a question whether it holds a file share.
  const holdsFile = onceEach((path) => isFileAt(`${root}/${path}`));
  return {
    root,
    text: onceEach(async (path) => textOf(`${root}/${path}`, await holdsFile(path))),
    holdsFile,
  };
}
