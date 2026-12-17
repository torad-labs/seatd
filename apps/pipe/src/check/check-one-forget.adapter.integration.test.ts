import { expect, test } from "bun:test";
import {
  makeFolderSync,
  makePrivateFolderSync,
  readTextSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { conversingAgent, type DeleteWay } from "./_check-agy-scene.ts";
import { readRecords } from "./check-host.adapter.ts";
import type { ConversationMark } from "./check-record.types.ts";

/*
 * A check run that is not kept, started from source, against a scripted agy that opens a conversation in a store of
 * its own. The scripted agent is the edge; the translator, the recorder and the check are this build's own. This
 * protects that the check writes nothing in the agent's store, asks the agent's own delete for the one conversation
 * it created, by its id, and records it; that a stop signal while the delete runs still writes the record; that a
 * second one ends the run at once, with one delete asked and the record saying the conversation may still be there;
 * and that a delete that hangs while a process it left holds its output ends at its bound, the lock given back.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const TEST_MS = 90_000;
const INTERRUPTED_EXIT = 130;
/** How long the scripted agent's delete takes: a moment, long enough for a signal to arrive in it, or far longer. */
const QUICK_DELETE_MS = 100;
const DELETE_MS = 1500;
const LONG_DELETE_MS = 30_000;
/** The delete's bound in the run whose delete hangs. */
const HANG_FORGET_MS = 2000;
/** How soon a run must end once its end is due; far short of a hung delete, or a hold on its pipes. */
const ENDS_WITHIN_MS = 10_000;
/** Between two signals, so the system delivers them as two. */
const SIGNAL_GAP_MS = 200;
const POLL_MS = 50;
const WAIT_MS = 60_000;
const SHORT_TIMES = { times: { startMs: 3000, scenarioMs: 3000, quietMs: 100, stopMs: 3000 } };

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
  readonly holder: string;
  readonly id: string;
  readonly way: DeleteWay;
  readonly before: ReturnType<typeof storeOf>;
  readonly bin: string;
}

/** A run's scene: a seatd root with short times, an agent store holding another conversation, and the scripted agy. */
async function forgetScene(
  folder: string,
  input: { readonly way: DeleteWay; readonly forgetMs: number | undefined },
): Promise<ForgetScene> {
  const scene = {
    root: `${folder}/root`,
    store: `${folder}/agent-store`,
    asked: `${folder}/asked.jsonl`,
    holder: `${folder}/holder.pid`,
    id: crypto.randomUUID(),
    way: input.way,
  };
  makeFolderSync(scene.root);
  await Bun.write(`${scene.store}/conversations/${crypto.randomUUID()}.db`, "another conversation");
  await Bun.write(`${scene.store}/index.json`, JSON.stringify(["another"]));
  const check = { times: { ...SHORT_TIMES.times, forgetMs: input.forgetMs } };
  await Bun.write(
    `${scene.root}/harness-profiles.json`,
    JSON.stringify([{ provider: "claude", pipeHarnessMap: { harnesses: { antigravity: { check } } } }]),
  );
  return {
    ...scene,
    before: storeOf(scene.store),
    bin: conversingAgent(folder, { ...scene, bun: process.execPath }),
  };
}

/** Starts a check run that is not kept, from source, against the scene's scripted agy. */
function startCheck(folder: string, scene: ForgetScene): Bun.Subprocess<"ignore", "ignore", "ignore"> {
  return Bun.spawn([process.execPath, PIPE, "--check", "antigravity", "--root", scene.root], {
    env: Object.fromEntries([
      ["PATH", `${scene.bin}:${Bun.env.PATH ?? ""}`],
      ["HOME", folder],
      ["TMPDIR", folder],
      ["LANG", "C"],
    ]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
}

/** Every delete the scripted agy was asked for, in order. */
function askedOf(scene: ForgetScene): readonly unknown[] {
  return (readTextSync(scene.asked) ?? "")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line));
}

/** Waits until `isDone` holds, or `deadline` passes; answers whether it held. */
async function until(isDone: () => boolean, deadline: number): Promise<boolean> {
  if (isDone()) {
    return true;
  }
  if (Date.now() > deadline) {
    return false;
  }
  await Bun.sleep(POLL_MS);
  return until(isDone, deadline);
}

/** Waits for the run's exit for at most `limitMs`; answers its code, or undefined when it did not end. */
async function exitWithin(check: Bun.Subprocess, limitMs: number): Promise<number | undefined> {
  return await Promise.race([check.exited, Bun.sleep(limitMs).then(() => undefined)]);
}

function conversationOf(scene: ForgetScene): ConversationMark | undefined {
  return readRecords(scene.root, "antigravity").at(-1)?.conversation;
}

const QUICK: DeleteWay = { deleteMs: QUICK_DELETE_MS, isHanging: false };

test(
  "a run that is not kept changes nothing in the agent's store but through the agent's own delete of its conversation",
  () =>
    inFolder("seatd-check-forget-test-", async (folder) => {
      const scene = await forgetScene(folder, { way: QUICK, forgetMs: undefined });
      await startCheck(folder, scene).exited;

      expect(askedOf(scene)).toEqual([["conversations", "clean", "--yes", scene.id]]);
      expect(conversationOf(scene)).toEqual({ id: scene.id, isRemoved: true, reason: undefined });
      expect(storeOf(scene.store)).toEqual(scene.before);
    }),
  TEST_MS,
);

test(
  "a stop signal while the agent's delete runs lets it finish and still writes the run's record",
  () =>
    inFolder("seatd-check-signal-test-", async (folder) => {
      const scene = await forgetScene(folder, {
        way: { deleteMs: DELETE_MS, isHanging: false },
        forgetMs: undefined,
      });
      const check = startCheck(folder, scene);
      const isAsked = await until(() => askedOf(scene).length > 0, Date.now() + WAIT_MS);
      check.kill("SIGTERM");

      expect({ isAsked, code: await check.exited }).toEqual({ isAsked: true, code: INTERRUPTED_EXIT });
      expect(askedOf(scene)).toEqual([["conversations", "clean", "--yes", scene.id]]);
      expect(conversationOf(scene)).toEqual({ id: scene.id, isRemoved: true, reason: undefined });
    }),
  TEST_MS,
);

test(
  "a second stop signal while the agent's delete runs ends the run at once, recording the conversation as maybe kept",
  () =>
    inFolder("seatd-check-forced-test-", async (folder) => {
      const scene = await forgetScene(folder, {
        way: { deleteMs: LONG_DELETE_MS, isHanging: false },
        forgetMs: undefined,
      });
      const check = startCheck(folder, scene);
      const isAsked = await until(() => askedOf(scene).length > 0, Date.now() + WAIT_MS);
      check.kill("SIGTERM");
      await Bun.sleep(SIGNAL_GAP_MS);
      check.kill("SIGTERM");

      expect({ isAsked, code: await exitWithin(check, ENDS_WITHIN_MS) }).toEqual({
        isAsked: true,
        code: INTERRUPTED_EXIT,
      });
      expect(askedOf(scene)).toEqual([["conversations", "clean", "--yes", scene.id]]);
      expect(conversationOf(scene)).toMatchObject({ id: scene.id, isRemoved: false });
      expect(conversationOf(scene)?.reason).toStartWith("a second stop signal ended the run");
    }),
  TEST_MS,
);

test(
  "a delete that hangs while a process it left holds its output ends at its bound, and the run gives its lock back",
  () =>
    inFolder("seatd-check-hung-test-", async (folder) => {
      const scene = await forgetScene(folder, {
        way: { deleteMs: 0, isHanging: true },
        forgetMs: HANG_FORGET_MS,
      });
      try {
        const check = startCheck(folder, scene);
        const isAsked = await until(() => askedOf(scene).length > 0, Date.now() + WAIT_MS);

        expect(isAsked).toBe(true);
        expect(await exitWithin(check, HANG_FORGET_MS + ENDS_WITHIN_MS)).toBeDefined();
        expect(readTextSync(`${scene.root}/agent-checks/antigravity.lock`)).toBeUndefined();
        expect(conversationOf(scene)).toMatchObject({ id: scene.id, isRemoved: false });
        expect(conversationOf(scene)?.reason).toEndWith(
          `conversations clean --yes ${scene.id} did not end within ${String(HANG_FORGET_MS)} ms and was ended`,
        );
      } finally {
        endHolder(scene.holder);
      }
    }),
  TEST_MS,
);

/** Ends the process the hanging delete left holding its output, if it started one. */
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
