import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { BRAIN_VARIABLE, CONTROL_VARIABLE, FAKE_AGY_PROGRAM } from "./_acp-fake-agy.adapter.ts";
import type { FakeAgyCue } from "./_acp-fake-agy-wire.adapter.ts";
import { isPidAlive, ownGroup } from "./_acp-job-probe.adapter.ts";
import { type End, own, ownFolder } from "./_acp-owned-processes.ts";
import { packagedPipe, REPOSITORY } from "./_acp-product-build.adapter.ts";
import {
  endReading,
  type FrameWait,
  frameOf,
  newReading,
  type Reading,
  readLines,
  takeLine,
  until,
  type Wait,
  wake,
} from "./_acp-product-reading.ts";
import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord } from "./acp-json.policy.ts";

/*
 * One product test's world: the packaged `seatd-pipe` started the way Claude Desktop starts it for a Gemini session,
 * in a tree of its own under /tmp, with nothing of the person's machine in reach. The launcher is given a harness
 * map, a `claude` it stands in for and Desktop's own arguments; its HOME, runtime, config and temp folders are the
 * tree's; its seatd root names a folder that does not exist, so no daemon is asked; and the `agy` its PATH finds is
 * the test's stand-in (`_acp-fake-agy.adapter.ts`). Everything between Desktop's lines and that `agy` is the
 * product: the launcher, the translator it starts itself as, the launch witness with its hook and shims.
 *
 * The launcher leads a group of its own, so its end takes the translator and the `agy` it started with it; the jobs
 * `agy` starts lead groups of their own and run only while the tree's lease file exists.
 */

const HARNESS_MAP = `${REPOSITORY}fixtures/splice-harness-map/desktop-harnesses.v1.json`;
/** System tools only: the stand-in `agy` and `claude` come first, and nothing of the person's own PATH follows. */
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const GEMINI_MODEL = "claude-antigravity--gem-4-neon";
const ANNOUNCED = new Bun.Glob("agy-*.json");
const TICK_MS = 25;

/** One `agy` process the translator started, by the control port it announced. */
interface FakeAgy {
  readonly pid: number;
  cue(cue: FakeAgyCue): Promise<JsonRecord>;
}

interface ProductWorld {
  readonly root: string;
  /** Where the test's jobs write what they are and that they still run. */
  readonly jobsDir: string;
  /** Every job runs only while this file exists: removing the tree ends them all. */
  readonly lease: string;
  /** Everything the launcher has written to Desktop, in order. */
  readonly frames: readonly JsonRecord[];
  /** Desktop's next line to the launcher. */
  send(frame: JsonRecord): void;
  /** The first frame `wait` takes, now or when it arrives; fails when the launcher ends first. */
  frame(wait: FrameWait): Promise<JsonRecord>;
  /** Runs `wait.settled` again at every frame and tick until it holds; fails when the launcher ends first. */
  until(wait: Wait): Promise<void>;
  /** Shows `observer` every frame as it is read, before anyone waiting on it is woken. */
  observe(observer: (frame: JsonRecord) => void): void;
  /** The `agy` the translator runs now: the last one announced that still runs, waited for when there is none. */
  agy(): Promise<FakeAgy>;
  /** How many `agy` processes have been started in this world's tree, running or not. */
  agyCount(): number;
  /** Closes Desktop's side and waits for the launcher's end; what it exited with. */
  close(): Promise<number>;
  /** The launcher's own pid: it leads the group of everything it started but the jobs. */
  readonly launcherPid: number;
  /** The folder the launcher publishes its events in; none in a world whose launcher is not observed. */
  readonly eventsDir: string | undefined;
  /** Kills the launcher alone and at once, as a kill of the CLI does: nothing it started is signalled from here. */
  killLauncher(): void;
}

interface WorldOptions {
  /** Desktop's arguments after the ones every session has; `--resume` or `--session-id` among them. */
  readonly sessionArgs?: readonly string[];
  /** A tree an earlier world of the same test left, to start a second launcher in (a restart). */
  readonly root?: string;
  /** The launcher is asked for its events (`--events`), as one an observer watches is: it then holds its program's output. */
  readonly isObserved?: boolean;
}

function fakeAgyScript(root: string): string {
  const given = `${CONTROL_VARIABLE}='${root}/agy-control' ${BRAIN_VARIABLE}='${fixtureBrainOf(`${root}/home`)}'`;
  return ["#!/bin/sh", `${given} exec '${process.execPath}' '${FAKE_AGY_PROGRAM}' "$@"`, ""].join("\n");
}

/** A `claude` that must never run: the launcher stands in for it, and a run of it is a failure the test can see. */
function standInScript(root: string): string {
  return ["#!/bin/sh", `echo run >> '${root}/claude-was-run'`, "exit 97", ""].join("\n");
}

async function layTree(root: string): Promise<void> {
  const folders = ["home", "run", "config", "tmp", "bin", "project", "jobs", "agy-control/sessions"];
  const made = Bun.spawnSync([
    "/bin/mkdir",
    "-p",
    "-m",
    "700",
    ...folders.map((folder) => `${root}/${folder}`),
  ]);
  if (made.exitCode !== 0) {
    throw new Error(`could not lay the world under ${root}`);
  }
  await Bun.write(`${root}/bin/agy`, fakeAgyScript(root));
  await Bun.write(`${root}/bin/claude`, standInScript(root));
  await Bun.write(`${root}/lease`, "");
  Bun.spawnSync(["/bin/chmod", "700", `${root}/bin/agy`, `${root}/bin/claude`]);
}

function envOf(root: string): Record<string, string> {
  return Object.fromEntries([
    ["HOME", `${root}/home`],
    ["XDG_RUNTIME_DIR", `${root}/run`],
    ["XDG_CONFIG_HOME", `${root}/config`],
    ["XDG_STATE_HOME", `${root}/home/.local/state`],
    ["XDG_DATA_HOME", `${root}/home/.local/share`],
    ["XDG_CACHE_HOME", `${root}/home/.cache`],
    ["TMPDIR", `${root}/tmp`],
    ["SEATD_ROOT", `${root}/no-daemon-here`],
    ["CLAUDE_CODE_HOST_SESSION_ID", `local_${crypto.randomUUID()}`],
    ["CLAUDE_CODE_ENTRYPOINT", "claude-desktop"],
    ["PATH", `${root}/bin:${SYSTEM_PATH}`],
  ]);
}

/**
 * The folder an observed launcher is to make for its events: new, in the tree, and named by the tree's real path,
 * since the launcher takes no folder that a link leads to.
 */
async function eventsDirOf(root: string, options: WorldOptions): Promise<string | undefined> {
  if (options.isObserved !== true) {
    return undefined;
  }
  return `${(await realPathOf(root)) ?? root}/events`;
}

/** The launcher's command line as Desktop writes it for a Gemini session, its own options first. */
function desktopArgv(
  pipe: string,
  root: string,
  given: { readonly sessionArgs: readonly string[]; readonly eventsDir: string | undefined },
): string[] {
  const { sessionArgs } = given;
  const claudeArgs = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
  const permissionArgs = ["--permission-prompt-tool", "stdio", "--permission-mode", "default"];
  let observed: string[] = [];
  if (given.eventsDir !== undefined) {
    observed = ["--events", given.eventsDir];
  }
  return [
    pipe,
    ...observed,
    "--harness-map",
    HARNESS_MAP,
    "--",
    `${root}/bin/claude`,
    ...claudeArgs,
    ...permissionArgs,
    "--model",
    GEMINI_MODEL,
    ...sessionArgs,
  ];
}

async function cueOf(port: number, cue: FakeAgyCue): Promise<JsonRecord> {
  const response = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify(cue) });
  const answer: unknown = await response.json();
  if (!isJsonRecord(answer)) {
    throw new Error(`fake agy answered ${cue.cue} with no object`);
  }
  if (typeof answer.error === "string") {
    throw new Error(`fake agy refused ${cue.cue}: ${answer.error}`);
  }
  return answer;
}

/** Whether the process is still there to be asked: only "no such process" says it is not. */
function isThere(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

/** The `agy` processes announced in the control folder that still run, oldest first. */
async function announcedAgys(root: string): Promise<readonly FakeAgy[]> {
  const agys: FakeAgy[] = [];
  for (const name of [...ANNOUNCED.scanSync({ cwd: `${root}/agy-control` })].toSorted()) {
    const announced: unknown = await Bun.file(`${root}/agy-control/${name}`).json();
    if (isJsonRecord(announced) && typeof announced.port === "number" && typeof announced.pid === "number") {
      const { port, pid } = announced;
      if (isThere(pid)) {
        agys.push({ pid, cue: (cue: FakeAgyCue): Promise<JsonRecord> => cueOf(port, cue) });
      }
    }
  }
  return agys;
}

/**
 * The last `agy` announced, once it is one that runs. An `agy` that has exited and that its translator has not yet
 * reaped still answers to its pid and has no port to be asked on: it is no `agy` to ask, and the one that takes its
 * place is waited for.
 */
async function agyOf(root: string, reading: Reading): Promise<FakeAgy> {
  let last: FakeAgy | undefined;
  await until(reading, {
    what: "an agy to be started",
    settled: async (): Promise<boolean> => {
      const candidate = (await announcedAgys(root)).at(-1);
      last = undefined;
      if (candidate !== undefined && isPidAlive(candidate.pid)) {
        last = candidate;
      }
      return last !== undefined;
    },
  });
  if (last === undefined) {
    throw new Error("no agy was started");
  }
  return last;
}

/** Starts the launcher in a group of its own and registers its end, the lease's and the reading tick's. */
function startLauncher(ends: End[], argv: string[], root: string): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const child = Bun.spawn({
    cmd: argv,
    cwd: `${root}/project`,
    env: envOf(root),
    detached: true,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  ends.push(ownGroup(child.pid, root));
  // The jobs' lease goes before the launcher is ended, so no job outlives the test that started it.
  ends.push(
    own(() => {
      Bun.spawnSync(["rm", "-f", `${root}/lease`]);
    }),
  );
  return child;
}

/** Starts the packaged launcher as Desktop does and reads it; the caller's `ends` end it and remove its tree. */
async function openWorld(ends: End[], options: WorldOptions = {}): Promise<ProductWorld> {
  const pipe = await packagedPipe();
  const root = options.root ?? `/tmp/seatd-acp-product-${crypto.randomUUID()}`;
  if (options.root === undefined) {
    ends.push(ownFolder(root));
    await layTree(root);
  }
  const sessionArgs = options.sessionArgs ?? ["--session-id", crypto.randomUUID()];
  const eventsDir = await eventsDirOf(root, options);
  const child = startLauncher(ends, desktopArgv(pipe, root, { sessionArgs, eventsDir }), root);
  const reading = newReading();
  const read = Promise.all([
    readLines(child.stdout, (line: string): void => takeLine(reading, line)),
    readLines(child.stderr, (line: string): void => {
      reading.stderr.push(line);
    }),
  ]).then((): void => endReading(reading));
  // A file the product or a job writes wakes nobody: whoever waits on one is asked again as time passes.
  const tick = setInterval(() => wake(reading), TICK_MS);
  ends.push(own(() => clearInterval(tick)));
  return {
    root,
    jobsDir: `${root}/jobs`,
    lease: `${root}/lease`,
    frames: reading.frames,
    send: (line: JsonRecord): void => {
      child.stdin.write(`${JSON.stringify(line)}\n`);
      child.stdin.flush();
    },
    frame: (wait: FrameWait): Promise<JsonRecord> => frameOf(reading, wait),
    until: (wait: Wait): Promise<void> => until(reading, wait),
    observe: (observer: (frame: JsonRecord) => void): void => {
      reading.observers.push(observer);
    },
    agy: (): Promise<FakeAgy> => agyOf(root, reading),
    agyCount: (): number => [...ANNOUNCED.scanSync({ cwd: `${root}/agy-control` })].length,
    close: async (): Promise<number> => {
      await child.stdin.end();
      const code = await child.exited;
      await read;
      return code;
    },
    launcherPid: child.pid,
    eventsDir,
    killLauncher: (): void => child.kill("SIGKILL"),
  };
}

export type { FakeAgy, ProductWorld, WorldOptions };
export { openWorld };
