// A tree of files a test writes under /tmp, removed once the test is done with it, and the processes a test runs.
import { type Environment, TEMP_FOLDER, withFolderFirstOnPath } from "./environment.ts";
import { folderOf, withoutTrailingSlash } from "./folder-path.ts";

/** This checkout's root, ending in a slash. */
const CHECKOUT = Bun.fileURLToPath(new URL("..", import.meta.url));

/** A file of a git tree, and the text a test writes into it. */
interface Rewrite {
  readonly path: string;
  /** As long as what the file holds, so its size does not tell the change. */
  readonly text: string;
}

/** What a process a test ran printed, and how it exited. */
interface Finished {
  readonly stdout: string;
  readonly stderr: string;
  readonly exit: number;
}

/** Where a test runs a process: its folder, and the environment it gets, RUNNING_BUN_ENV when none is given. */
interface RunOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Where the program `name` is: the Bun running the test for `bun`, else the one PATH names, or null. */
function programNamed(name: string): string | null {
  if (name === "bun") {
    return process.execPath;
  }
  return Bun.which(name);
}

/**
 * A second long past, January 1, 2001 at midnight local time, as POSIX `touch -t` takes it: GNU's and macOS's `touch`
 * both read it, where `-d @<seconds>` is GNU's alone.
 */
export const LONG_PAST = "200101010000.00";

/**
 * This process's environment with the folder of the Bun running the tests first on PATH: what a test's child gets by
 * default. Every bun the child starts, as `bun --bun x` and a script's own `bun` do, is then the Bun under test, never
 * what the machine's PATH names first, such as a mise shim that needs a version mise's config sets. The folder is
 * Bun's own install folder, which holds bun and bunx.
 */
export const RUNNING_BUN_ENV: Environment = withFolderFirstOnPath(Bun.env, folderOf(process.execPath));

/**
 * Runs `command` to its end, in exactly the environment `options` gives, else in this process's with the Bun running
 * the tests first on PATH.
 */
export async function runToEnd(command: readonly string[], { cwd, env }: RunOptions): Promise<Finished> {
  const child = Bun.spawn([...command], {
    cwd,
    env: { ...(env ?? RUNNING_BUN_ENV) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exit };
}

/** Runs `command` as a test's setup and gives what it printed, or throws with what it said when it fails. */
export async function setUp(command: readonly string[], options: RunOptions): Promise<string> {
  const run = await runToEnd(command, options);
  if (run.exit !== 0) {
    throw new Error(`${command.join(" ")} exited ${run.exit} in a test's setup: ${run.stderr.trim()}`);
  }
  return run.stdout;
}

/**
 * Runs git in `tree` as a test's setup, with a fixed author, and gives what it printed, or throws with git's message
 * when git fails. Its environment is PATH alone beside what shuts out this machine's git config, global and system,
 * and the ignore and attributes files git finds under HOME. So no variable that points git at another repository or
 * index, as a hook's environment does, or that carries config, as `git -c` sets for the git it starts, reaches it, nor
 * a signing or a hook this machine's config sets. Environment names are the shell's, so they are entries.
 */
export function setUpGit(tree: string, ...args: readonly string[]): Promise<string> {
  return setUp(["git", "-c", "user.name=seatd", "-c", "user.email=seatd@localhost", ...args], {
    cwd: tree,
    env: Object.fromEntries([
      ["PATH", Bun.env.PATH],
      ["HOME", tree],
      ["GIT_CONFIG_GLOBAL", "/dev/null"],
      ["GIT_CONFIG_NOSYSTEM", "1"],
    ]),
  });
}

/** Makes `tree` a new git repository whose main holds every file in it. */
export async function commitOnMain(tree: string): Promise<void> {
  await setUpGit(tree, "init", "-q", "-b", "main");
  await setUpGit(tree, "add", "-A");
  await setUpGit(tree, "commit", "-q", "-m", "main");
}

/**
 * Links this checkout's node_modules into the tree at `tree`, so the project's runner, `bun --bun x --no-install`,
 * finds each tool there as it does in the checkout. The link goes with the tree, and what it points to stays.
 */
export async function linkNodeModules(tree: string): Promise<void> {
  const folder = withoutTrailingSlash(tree);
  await setUp(["ln", "-s", `${CHECKOUT}node_modules`, `${folder}/node_modules`], { cwd: folder });
}

/**
 * Makes the folder at the absolute path `folder` hold a link to each program `names` names on PATH, for a test that
 * hands a process a PATH of exactly those programs, and gives the folder. `bun` links the Bun running the test, never
 * the one PATH names: a version manager's shim there may find no Bun in the environment the test hands on. Throws when
 * a program is not on PATH, since the test runs it.
 */
export async function linkedPrograms(folder: string, names: readonly string[]): Promise<string> {
  await setUp(["mkdir", "-p", folder], { cwd: "/" });
  await Promise.all(
    names.map((name) => {
      const program = programNamed(name);
      if (program === null) {
        throw new Error(`${name} is not on PATH, and the test runs it`);
      }
      return setUp(["ln", "-s", program, `${folder}/${name}`], { cwd: folder });
    }),
  );
  return folder;
}

/**
 * Stages the file at `path` in the git tree at `tree`, then writes `text` into it so that only its content tells the
 * change, as when a file changes in the second git staged it. The file's mtime and the index's are set to one second
 * long past, so git, which trusts an entry's stat only when the index was written after the entry's second, must read
 * the file. git is told to compare only the mtime's seconds and the size, since ctime and the inode cannot be set back.
 */
export async function rewriteInStagedSecond(tree: string, { path, text }: Rewrite): Promise<void> {
  const folder = withoutTrailingSlash(tree);
  const file = `${folder}/${path}`;
  await setUpGit(folder, "config", "core.trustCtime", "false");
  await setUpGit(folder, "config", "core.checkStat", "minimal");
  await setUp(["touch", "-t", LONG_PAST, file], { cwd: folder });
  await setUpGit(folder, "add", "--", path);
  await Bun.write(file, text);
  await setUp(["touch", "-t", LONG_PAST, file, `${folder}/.git/index`], { cwd: folder });
}

/**
 * Writes `files` into a new folder under the temp folder, /tmp, runs `use` on its real path, which ends in no slash, and
 * removes it.
 */
export async function withTree<T>(
  files: Readonly<Record<string, string>>,
  use: (tree: string) => Promise<T>,
): Promise<T> {
  const tree = `${TEMP_FOLDER}/seatd-tree-${crypto.randomUUID()}`;
  try {
    await Promise.all(Object.entries(files).map(([path, text]) => Bun.write(`${tree}/${path}`, text)));
    // The tree's real path, as the kernel and Bun.resolveSync give it: /tmp is a link to /private/tmp on macOS.
    return await use((await setUp(["realpath", "--", tree], { cwd: tree })).trim());
  } finally {
    await Bun.spawn(["rm", "-rf", tree]).exited;
  }
}
