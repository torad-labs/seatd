import { waitUntil } from "./_program-session.ts";

/* A launcher in the daemon's place that a test holds at `--help`, so a launch is begun and nothing of it is started. */

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const NAME_LENGTH = 8;

/** What the launcher does when asked `--help`: waits until it is released, then answers as the real one. */
function holds(dir: string): string {
  return `while [ -e ${dir}/hold ]; do sleep 0.05; done`;
}

/** A launcher in the daemon's place: what it was asked and started, and the hold on its answer to `--help`. */
interface HeldLauncher {
  readonly path: string;
  /** The process of each `--help` asked so far, in order. */
  asked(): Promise<readonly number[]>;
  /** How many tools it was told to start. */
  started(): Promise<number>;
  /** Lets every `--help`, asked or still to come, answer. */
  release(): void;
}

async function linesOf(path: string): Promise<string[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return [];
  }
  return (await file.text()).split("\n").filter((line) => line !== "");
}

/**
 * The real launcher behind a script that notes each `--help` it is asked and holds its answer until
 * released, and notes each tool it is told to start. `onHelp` is what it does instead of holding.
 */
async function heldLauncher(
  resources: AsyncDisposableStack,
  onHelp: (dir: string) => string = holds,
): Promise<HeldLauncher> {
  const dir = `/tmp/seatd-probe-${crypto.randomUUID().slice(0, NAME_LENGTH)}`;
  const path = `${dir}/launcher`;
  const script = [
    "#!/bin/sh",
    'case "$*" in',
    `  --help) echo $$ >> ${dir}/asked; ${onHelp(dir)} ;;`,
    `  *--managed-v2*) echo start >> ${dir}/started ;;`,
    "esac",
    `exec ${PIPE} "$@"`,
  ];
  await Bun.write(`${dir}/hold`, "held");
  await Bun.write(path, `${script.join("\n")}\n`);
  Bun.spawnSync(["chmod", "700", path]);
  resources.defer(() => {
    Bun.spawnSync(["rm", "-rf", dir]);
  });
  return {
    path,
    asked: async () => (await linesOf(`${dir}/asked`)).map(Number),
    started: async () => (await linesOf(`${dir}/started`)).length,
    release: (): void => {
      Bun.spawnSync(["rm", "-f", `${dir}/hold`]);
    },
  };
}

/** Waits until the launcher was asked `--help` `count` times, and gives the process of each. */
async function askedTimes(launcher: HeldLauncher, count: number): Promise<readonly number[]> {
  return await waitUntil(`${count} asked --help`, async () => {
    const asked = await launcher.asked();
    if (asked.length >= count) {
      return asked;
    }
  });
}

export { askedTimes, heldLauncher };
