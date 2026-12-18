// What the pre-commit hook's tests share: the hook run for real as git runs it, by the shell its first line names,
// in a git repository written under /tmp. bun, Biome and ast-grep are stand-ins at the edge: scripts that log how
// they were called, so a test reads which tools the hook ran on the staged files.
import { linkedPrograms, runToEnd, setUp, withTree } from "../_temp-tree.ts";
import { folderOf } from "../lint-scope/tree-texts.ts";

const HOOK = Bun.fileURLToPath(new URL("../pre-commit.sh", import.meta.url));
/** The lines the hook drops from what ast-grep says, which it reads beside itself. */
const NOISE = Bun.fileURLToPath(new URL("../postinstall-noise.txt", import.meta.url));

/**
 * The programs the hook and the rig run beside bun, linked into a folder of their own for a run that keeps bun off
 * PATH, since a system folder such as /usr/bin may hold a bun too.
 */
const SYSTEM_PROGRAMS: readonly string[] = [
  "sh",
  "git",
  "mktemp",
  "rm",
  "cp",
  "xargs",
  "printf",
  "grep",
  "chmod",
  "ln",
  "dirname",
  "mkdir",
];
/** The folder of `bin/` a test writes, whose every file the rig makes runnable. */
const BIN = /^bin\//u;
/**
 * Where a shim on PATH, where a machine has one, finds the Bun behind it when HOME holds none: the folder above the one
 * holding the Bun running the tests, as `~/.bun` is above `~/.bun/bin/bun`, unless this environment names one.
 */
const BUN_INSTALL: string = Bun.env.BUN_INSTALL ?? folderOf(folderOf(process.execPath));

interface HookRun {
  readonly exit: number;
  readonly stderr: string;
  /** Each stand-in's call, in order. */
  readonly calls: readonly string[];
  /** Whether `.git/index` was other after the hook ran than before. A commit by path writes it itself. */
  readonly isIndexChanged: boolean;
  /** Whether the tree held node_modules once the hook ran, as a link too, however it came there. */
  readonly hasNodeModules: boolean;
}

/** The calls the stand-ins logged, in order, or none when no stand-in ran. */
async function callsIn(toolLog: string): Promise<string[]> {
  const log = Bun.file(toolLog);
  if (!(await log.exists())) {
    return [];
  }
  return (await log.text()).trim().split("\n");
}

/** How a run stages its files and starts the hook. */
interface HookOptions {
  /** What is staged beside the files under `apps/`. `apps/seat/seat.ts` when a test names nothing. */
  readonly stagedBesideApps?: readonly string[];
  /** Changes the repository once its files are staged, before the hook runs. */
  afterStaging?(tree: string): Promise<unknown>;
  /** Runs the hook as git does for a commit of the staged paths by path, rather than by itself. */
  readonly isCommitByPath?: boolean;
  /** Leaves every Bun off the hook's PATH, so it finds a bun only when a test stands one in. */
  readonly isBunOffPath?: boolean;
}

/**
 * The hook's PATH in the tree at `tree`: the stand-ins first, then a folder linking only the Bun running the test, so
 * that Bun runs the hook when no test stands one in and nothing else beside it is let in, then the system's folders;
 * or, for a run that keeps bun off PATH, a folder that links only the system programs the hook and the rig run.
 */
async function hookPath(tree: string, options: HookOptions): Promise<string> {
  if (options.isBunOffPath !== true) {
    return [
      `${tree}bin`,
      await linkedPrograms(`${tree}with-bun`, ["bun"]),
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ].join(":");
  }
  return [`${tree}bin`, await linkedPrograms(`${tree}without-bun`, SYSTEM_PROGRAMS)].join(":");
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** The bytes of the tree's `.git/index`, or empty bytes when no index exists yet. */
async function indexOf(tree: string): Promise<Uint8Array> {
  try {
    return await Bun.file(`${tree}.git/index`).bytes();
  } catch (error) {
    if (isMissingFile(error)) {
      return new Uint8Array(0);
    }
    throw error;
  }
}

/** runHook in the tree at `tree`, a new folder whose path ends in a slash, which holds the hook and `files`. */
async function hookIn(
  tree: string,
  files: Readonly<Record<string, string>>,
  options: HookOptions,
): Promise<HookRun> {
  const toolLog = `${tree}tools.log`;
  const besideApps = options.stagedBesideApps ?? [SEAT_SOURCE];
  const staged = [...besideApps, ...Object.keys(files).filter((path) => path.startsWith("apps/"))];
  // Environment names are the shell's, so they are entries rather than object keys. HOME and
  // GIT_CONFIG_NOSYSTEM keep this machine's git config, global and system, out of the test's git, so BUN_INSTALL
  // says where the Bun is that a shim would look for under the real HOME. LC_ALL makes the hook's tools read text
  // as UTF-8, as a seat's locale does.
  const env = Object.fromEntries([
    ["PATH", await hookPath(tree, options)],
    ["HOME", tree],
    ["GIT_CONFIG_NOSYSTEM", "1"],
    ["TOOL_LOG", toolLog],
    ["BUN_INSTALL", BUN_INSTALL],
    ["LC_ALL", "C.UTF-8"],
    // Keep OS bus routing so the ordinary resource runner can leave its coordinator scope.
    ["XDG_RUNTIME_DIR", Bun.env.XDG_RUNTIME_DIR],
    ["DBUS_SESSION_BUS_ADDRESS", Bun.env.DBUS_SESSION_BUS_ADDRESS],
    ["SYSTEMD_BUS_ADDRESS", Bun.env.SYSTEMD_BUS_ADDRESS],
  ]);
  const runnable = ["scripts/pre-commit.sh", ...Object.keys(files).filter((path) => BIN.test(path))];
  await Promise.all(runnable.map((path) => setUp(["chmod", "+x", `${tree}${path}`], { cwd: tree, env })));
  await setUp(["git", "init", "-q"], { cwd: tree, env });
  if (staged.length > 0) {
    await setUp(["git", "add", "--", ...staged], { cwd: tree, env });
  }
  await options.afterStaging?.(tree);
  const before = await indexOf(tree);
  const hook = await runToEnd(hookCommand(tree, staged, options), { cwd: tree, env });
  const after = await indexOf(tree);
  const nodeModules = await runToEnd(["sh", "-c", "[ -e node_modules ] || [ -L node_modules ]"], {
    cwd: tree,
  });
  return {
    exit: hook.exit,
    stderr: hook.stderr,
    calls: await callsIn(toolLog),
    isIndexChanged: !Bun.deepEquals(before, after),
    hasNodeModules: nodeModules.exit === 0,
  };
}

function hookCommand(tree: string, staged: readonly string[], options: HookOptions): string[] {
  if (options.isCommitByPath !== true) {
    return ["./scripts/pre-commit.sh"];
  }
  return [
    "sh",
    "-c",
    `ln -s ../../scripts/pre-commit.sh "${tree}.git/hooks/pre-commit" && exec git -c user.name=seatd -c user.email=seatd@localhost commit -q -m test -- "$@"`,
    "commit",
    ...staged,
  ];
}

/** The stand-in for bun, which the hook finds first on its PATH. */
const RUNNER = "bin/bun";

/**
 * A stand-in tool: it appends its name and arguments to the log and exits with `exit`. Each stand-in logs through
 * printf's `%s`, which prints its argument whole, where dash's echo would read a backslash in it as an escape.
 */
export const loggingTool = (name: string, exit = 0): string =>
  `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "$TOOL_LOG"\nexit ${exit}\n`;

/** A stand-in tool that logs each argument on a line of its own, so a test reads where one ends. */
export const eachArgumentTool = (name: string): string =>
  `#!/bin/sh\nfor argument in "$@"; do printf '%s\\n' "${name} argument: $argument" >> "$TOOL_LOG"; done\n`;

/** Where the runner's stand-in finds each tool's stand-in. */
export const BIOME = "bin/tools/biome";
export const AST_GREP = "bin/tools/ast-grep";

/**
 * The project's runner standing in: `bun --bun x --no-install <tool> <arguments>` runs the tool's stand-in, and any
 * other call, as one that would let bun fetch a tool or install, is logged and fails, saying how it was called. The
 * files `bun install` leaves in node_modules/.bin say the tools are installed.
 */
export const RUNNER_STAND_IN: Readonly<Record<string, string>> = {
  [RUNNER]: [
    "#!/bin/sh",
    `[ "$1 $2 $3" = "--bun x --no-install" ] || {`,
    `  printf '%s\\n' "bun $*" >> "$TOOL_LOG"`,
    `  printf '%s\\n' "bun stand-in: called as bun $*" >&2`,
    "  exit 127",
    "}",
    "shift 3",
    'tool="$1"',
    "shift",
    'exec "$(dirname "$0")/tools/$tool" "$@"',
    "",
  ].join("\n"),
  "node_modules/.bin/biome": "",
  "node_modules/.bin/ast-grep": "",
};

/** A bun that logs every call and, called to install, leaves the tools behind as `bun install` would. */
export const INSTALLING_RUNNER: Readonly<Record<string, string>> = {
  [RUNNER]: [
    "#!/bin/sh",
    `printf '%s\\n' "bun $*" >> "$TOOL_LOG"`,
    '[ "$1" = install ] && mkdir -p node_modules/.bin && : > node_modules/.bin/biome && : > node_modules/.bin/ast-grep',
    "exit 0",
    "",
  ].join("\n"),
};

/**
 * A package.json and the bun.lock that pins it, as a checkout has, so an install a hook guards with either still runs.
 * Its one dependency is a folder beside it, so a real `bun install --frozen-lockfile` fills node_modules offline.
 */
export const INSTALLABLE_PACKAGES: Readonly<Record<string, string>> = {
  "package.json": `{ "name": "seatd-tree", "private": true, "dependencies": { "seat-stub": "file:./seat-stub" } }\n`,
  "seat-stub/package.json": `{ "name": "seat-stub", "version": "0.0.0" }\n`,
  "bun.lock": [
    "{",
    '  "lockfileVersion": 2,',
    '  "configVersion": 1,',
    '  "workspaces": {',
    '    "": {',
    '      "name": "seatd-tree",',
    '      "dependencies": {',
    '        "seat-stub": "file:./seat-stub",',
    "      },",
    "    },",
    "  },",
    '  "packages": {',
    '    "seat-stub": ["seat-stub@file:seat-stub", {}],',
    "  }",
    "}",
    "",
  ].join("\n"),
};

/** The TypeScript file every run writes, and stages unless a test says otherwise. */
export const SEAT_SOURCE = "apps/seat/seat.ts";

/** The runner and the tools standing in, the tools logging each call on a line. */
export const LOGGING_TOOLS: Readonly<Record<string, string>> = {
  ...RUNNER_STAND_IN,
  [BIOME]: loggingTool("biome"),
  [AST_GREP]: loggingTool("ast-grep"),
};

/**
 * Writes `files` into a new repository with the hook, stages each of `files` under `apps/` and what
 * `options.stagedBesideApps` names, makes each file under `bin/` runnable, and runs the hook the way git
 * does, from the repository's top.
 */
export async function runHook(
  files: Readonly<Record<string, string>>,
  options: HookOptions = {},
): Promise<HookRun> {
  const written = {
    "scripts/pre-commit.sh": await Bun.file(HOOK).text(),
    "scripts/postinstall-noise.txt": await Bun.file(NOISE).text(),
    [SEAT_SOURCE]: "export const seat = 1;\n",
    ...files,
  };
  return await withTree(written, (folder) => hookIn(`${folder}/`, files, options));
}
