import { codeOf } from "@seatd/protocol/thrown-error";
import {
  makeFolderSync,
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { conversingAgent, type DeleteWay } from "./_check-agy-scene.adapter.ts";
import { readRecords } from "./check-host.adapter.ts";
import type { ConversationMark } from "./check-record.types.ts";

/*
 * A check run that is not kept, started from source, against a scripted agy that opens a conversation in a store of
 * its own (`_check-agy-scene.adapter.ts`), for the tests of how a run ends (`check-one-forget.adapter.integration.test.ts`,
 * `check-one-end.adapter.integration.test.ts`): the scene, the run, and what the run left to be read.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const POLL_MS = 50;
const SHORT_TIMES = { startMs: 30_000, scenarioMs: 300, quietMs: 100, stopMs: 10_000 };
/** The scripted agent runs no command, so no scenario has one to wait for. */
const BACKGROUND_MS = 0;

/** Runs `body` in a private folder of its own, removed when it ends; integration tests run concurrently. */
async function inFolder(prefix: string, body: (folder: string) => Promise<void>): Promise<void> {
  const folder = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", prefix);
  try {
    await body(folder);
  } finally {
    removeFolderSync(folder);
  }
}

/** Every file of the agent's store under `store`, with its text, in a fixed order. */
function storeOf(store: string): readonly { readonly path: string; readonly text: string }[] {
  return [...new Bun.Glob("**/*").scanSync({ cwd: store, dot: true, onlyFiles: true })]
    .toSorted((left, right) => left.localeCompare(right))
    .map((path) => ({ path, text: readTextSync(`${store}/${path}`) ?? "" }));
}

interface ForgetScene {
  readonly root: string;
  readonly store: string;
  readonly asked: string;
  readonly envs: string;
  readonly pids: string;
  /** Where the scripted agent notes each prompt it is sent: a line each, the first once a scenario has begun. */
  readonly prompted: string;
  /** Where the check's own error stream is written. */
  readonly stderr: string;
  readonly holder: string;
  readonly id: string;
  readonly way: DeleteWay;
  readonly before: ReturnType<typeof storeOf>;
  readonly bin: string;
}

/** A run's scene: a seatd root with short times, an agent store holding another conversation, and the scripted agy. */
async function forgetScene(
  folder: string,
  input: {
    readonly way: DeleteWay;
    readonly forgetMs: number | undefined;
    /** Bounds that replace the short ones, for a run that only a stop signal may end. */
    readonly bounds?: { readonly startMs: number; readonly scenarioMs: number } | undefined;
  },
): Promise<ForgetScene> {
  const scene = {
    root: `${folder}/root`,
    store: `${folder}/agent-store`,
    asked: `${folder}/asked.jsonl`,
    envs: `${folder}/delete-envs.jsonl`,
    pids: `${folder}/agent-pids.jsonl`,
    prompted: `${folder}/agent-prompts.txt`,
    stderr: `${folder}/check-stderr.log`,
    holder: `${folder}/holder.pid`,
    id: crypto.randomUUID(),
    way: input.way,
  };
  makeFolderSync(scene.root);
  await Bun.write(`${scene.store}/conversations/${crypto.randomUUID()}.db`, "another conversation");
  await Bun.write(`${scene.store}/index.json`, JSON.stringify(["another"]));
  const times = { ...SHORT_TIMES, ...input.bounds, forgetMs: input.forgetMs };
  const check = { times, backgroundMs: BACKGROUND_MS };
  await Bun.write(
    `${scene.root}/harness-profiles.json`,
    JSON.stringify([{ provider: "claude", pipeHarnessMap: { harnesses: { antigravity: { check } } } }]),
  );
  return {
    ...scene,
    before: storeOf(scene.store),
    bin: conversingAgent(folder, scene),
  };
}

/** Starts a check run that is not kept, from source, against the scene's scripted agy. */
function startCheck(
  folder: string,
  scene: ForgetScene,
  more: readonly (readonly [string, string])[] = [],
): Bun.Subprocess {
  return Bun.spawn([process.execPath, PIPE, "--check", "antigravity", "--root", scene.root], {
    env: Object.fromEntries([
      ["PATH", `${scene.bin}:${Bun.env.PATH ?? ""}`],
      ["HOME", folder],
      ["TMPDIR", folder],
      ["LANG", "C"],
      ...more,
    ]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: Bun.file(scene.stderr),
  });
}

/** Each line the scripted agy noted in `file`, in order: what each delete was asked, or the names it was given. */
function linesOf(file: string): readonly unknown[] {
  return (readTextSync(file) ?? "")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line));
}

/** Waits until `isDone` holds, looking every `pollMs`, or `deadline` passes; answers whether it held. */
async function until(isDone: () => boolean, deadline: number, pollMs = POLL_MS): Promise<boolean> {
  if (isDone()) {
    return true;
  }
  if (Date.now() > deadline) {
    return false;
  }
  await Bun.sleep(pollMs);
  return until(isDone, deadline, pollMs);
}

/** Waits until the scripted agent has been sent the first scenario's message, or `deadline` passes; answers whether it was. */
function promptedBy(scene: ForgetScene, deadline: number): Promise<boolean> {
  return until(() => readTextSync(scene.prompted) !== undefined, deadline);
}

/** Waits for the run's exit for at most `limitMs`; answers its code, or undefined when it did not end. */
async function exitWithin(check: Bun.Subprocess, limitMs: number): Promise<number | undefined> {
  return await Promise.race([check.exited, Bun.sleep(limitMs).then(() => undefined)]);
}

function conversationOf(scene: ForgetScene): ConversationMark | undefined {
  return readRecords(scene.root, "antigravity").at(-1)?.conversation;
}

/** The check's lock, as the next run finds it: its text, or undefined when it was given back. */
function lockOf(scene: ForgetScene): string | undefined {
  return readTextSync(`${scene.root}/agent-checks/antigravity.lock`);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return codeOf(error) !== "ESRCH";
  }
}

/** Kills `pid` if it still runs; one already gone is no failure. */
function killIfRunning(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error: unknown) {
    if (codeOf(error) !== "ESRCH") {
      throw error;
    }
  }
}

/** Ends the process that a hanging delete left holding its output and noted in `file`, if it started one. */
function endHolder(file: string): void {
  const pid = Number(readTextSync(file));
  if (Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error: unknown) {
      process.stderr.write(`the holder ${String(pid)} was already gone: ${String(error)}\n`);
    }
  }
}

export type { ForgetScene };
export {
  conversationOf,
  endHolder,
  exitWithin,
  forgetScene,
  inFolder,
  isRunning,
  killIfRunning,
  linesOf,
  lockOf,
  promptedBy,
  startCheck,
  storeOf,
  until,
};
