import { PREFIX } from "./_acp-product-build-folder.adapter.ts";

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
}

interface Claimed {
  readonly isInRoot: boolean;
  readonly code: number;
  readonly said: readonly string[];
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
  return Bun.spawn({
    cmd: [RUNTIME, "-e", source],
    env: { ...Bun.env, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** A process that claims its folder in `root` (the default place when none is given) with `env` added to its own. */
async function claimer(root?: string, env: Readonly<Record<string, string>> = {}): Promise<Claimer> {
  const child = run(claimsIn(root), env);
  return { process: child, folder: await firstLine(child.stdout) };
}

async function stopped(claimed: Claimer): Promise<number> {
  claimed.process.stdin.end();
  return await claimed.process.exited;
}

async function madeFolder(): Promise<string> {
  return (await Bun.$`mktemp -d /tmp/acpt.XXXXXX`.quiet().text()).trim();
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

/** What a claimer that has ended said on stderr, and how it ended. */
async function endedWith(root: string, claimed: Claimer): Promise<Claimed> {
  claimed.process.stdin.end();
  const [text, code] = await Promise.all([
    new Response(claimed.process.stderr).text(),
    claimed.process.exited,
  ]);
  return {
    isInRoot: claimed.folder.startsWith(`${root}/${PREFIX}`),
    code,
    said: text.split("\n").filter((line) => line.length > 0),
  };
}

/** One claim made in `root` by a process started with `path` for its `PATH`, and the lines it said on stderr. */
async function claimedWith(root: string, path: string): Promise<Claimed> {
  return await endedWith(root, await claimer(root, Object.fromEntries([["PATH", path]])));
}

/** Runs `claim` with a root and a `PATH` folder of its own, and removes both after. */
async function inTrouble(
  programs: readonly string[],
  claim: (root: string, path: string) => Promise<void>,
): Promise<void> {
  const root = await madeFolder();
  const bin = await pathWith(...programs);
  try {
    await claim(root, bin);
  } finally {
    await Bun.$`rm -rf ${root} ${bin}`.quiet();
  }
}

export type { Claimed, Claimer };
export {
  ADAPTER,
  claimedWith,
  claimer,
  endedWith,
  exists,
  firstLine,
  inTrouble,
  madeFolder,
  RUNTIME,
  run,
  stopped,
};
