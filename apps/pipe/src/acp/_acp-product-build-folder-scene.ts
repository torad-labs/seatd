import { owning } from "./_acp-owned-processes.ts";
import { type Ending, waitUntil } from "./_acp-wait.ts";

/*
 * What the tests of the build folder (`_acp-product-build-folder.adapter.ts`) share: processes that claim a folder, run
 * as processes of their own, which is the only way two builds can be made at once or a kill can come in the middle of
 * one.
 */

const HERE: string = import.meta.dir;
const ADAPTER = `${HERE}/_acp-product-build-folder.adapter.ts`;
const RUNTIME: string = Bun.argv[0] ?? "bun";

interface Claimer {
  readonly process: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly folder: string;
  /** The helper that removes the folder: the one program the claimer started and keeps; none when it started none. */
  readonly helper: number | undefined;
}

/** The folder is claimed, said on a line, and the process then waits for its input to close. */
function claimsIn(root: string | undefined): string {
  return `
import { claimBuildFolder } from "${ADAPTER}";
console.log(await claimBuildFolder(${JSON.stringify(root)}));
for await (const ignored of Bun.stdin.stream()) {}
`;
}

function exists(path: string): boolean {
  return Bun.spawnSync(["test", "-e", path]).success;
}

/** The first line a stream says. */
async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let said = "";
  for await (const chunk of stream) {
    said += decoder.decode(chunk, { stream: true });
    if (said.includes("\n")) {
      break;
    }
  }
  return said.split("\n")[0] ?? "";
}

function run(
  source: string,
  env: Readonly<Record<string, string>> = {},
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  return owning(
    Bun.spawn({
      cmd: [RUNTIME, "-e", source],
      env: { ...Bun.env, ...env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
}

/** The helper `pid` has started and still keeps, which is the only child a claimer has once it has claimed. */
async function helperOf(pid: number): Promise<number | undefined> {
  const found = (await Bun.$`pgrep -P ${pid}`.quiet().nothrow().text())
    .split("\n")
    .filter((line) => line.length > 0);
  if (found.length === 1) {
    return Number(found[0]);
  }
  return undefined;
}

/** A process that claims its folder in `root` (the default place when none is given) with `env` added to its own. */
async function claimer(root?: string, env: Readonly<Record<string, string>> = {}): Promise<Claimer> {
  const child = run(claimsIn(root), env);
  const folder = await firstLine(child.stdout);
  return { process: child, folder, helper: await helperOf(child.pid) };
}

/** Whether `pid` is gone, or ended and only waiting to be reaped. */
function hasEnded(pid: number): boolean {
  const looked = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const state = looked.stdout.toString().trim();
  return state.length === 0 || state.startsWith("Z");
}

/**
 * The ending of the helpers `pids` name: all of them have ended. A wait for a folder to go is over then, with the folder
 * still there if no helper removed it, and does not run to the runner's limit.
 */
function endingOfHelpers(pids: readonly number[]): Ending {
  return {
    exited: waitUntil(() => pids.every(hasEnded), "the helpers to end"),
    reason: (): Promise<string | undefined> => {
      if (pids.every(hasEnded)) {
        return Promise.resolve("the helper that removes the folder has ended, and the folder is still there");
      }
      return Promise.resolve(undefined);
    },
  };
}

/** The ending of what removes the folders of these claimers. */
function removalEnding(...claimers: readonly Claimer[]): Ending {
  const pids = claimers.map((claimed) => claimed.helper).filter((helper) => helper !== undefined);
  if (pids.length !== claimers.length) {
    throw new Error("a claimer has no helper whose end could be waited for");
  }
  return endingOfHelpers(pids);
}

async function stopped(claimed: Claimer): Promise<number> {
  claimed.process.stdin.end();
  return await claimed.process.exited;
}

/** The helpers that were given the folder `name` to remove, found by their command line, those still there. */
async function helpersOf(name: string): Promise<number[]> {
  const found = (await Bun.$`pgrep -f ${name}`.quiet().nothrow().text()).split("\n");
  return found.filter((line) => line.length > 0).map(Number);
}

const made: string[] = [];

/** A folder of the tests' own, removed when the file ends (`removeMadeFolders`), so a run that failed leaves none. */
async function madeFolder(): Promise<string> {
  const folder = (await Bun.$`mktemp -d /tmp/acpt.XXXXXX`.quiet().text()).trim();
  made.push(folder);
  return folder;
}

/** Removes every folder `madeFolder` made: the tests of a file call it in their `afterAll`. */
function removeMadeFolders(): void {
  if (made.length > 0) {
    Bun.spawnSync(["rm", "-rf", "--", ...made]);
    made.length = 0;
  }
}

/** A process that claims in `root` and waits to be killed, as a test kills it at a moment of its own. */
function claimsAndWaits(root: string): string {
  return `
import { claimBuildFolder } from "${ADAPTER}";
await claimBuildFolder(${JSON.stringify(root)});
await new Promise(() => {});
`;
}

/** A folder at `path` that goes when the file ends, as the build folders of an earlier process are left. */
async function madeAt(path: string): Promise<string> {
  await Bun.$`mkdir -p ${path}`.quiet();
  made.push(path);
  return path;
}

/** A folder holding only the named programs, as a `PATH` that lacks every other. */
async function pathWith(...programs: readonly string[]): Promise<string> {
  const bin = await madeFolder();
  for (const program of programs) {
    const found = Bun.which(program);
    if (found === null) {
      throw new Error(`${program} is not on this machine's PATH`);
    }
    await Bun.$`ln -s ${found} ${bin}/${program}`.quiet();
  }
  return bin;
}

export {
  ADAPTER,
  claimer,
  claimsAndWaits,
  endingOfHelpers,
  exists,
  helpersOf,
  madeAt,
  madeFolder,
  pathWith,
  RUNTIME,
  removalEnding,
  removeMadeFolders,
  run,
  stopped,
};
