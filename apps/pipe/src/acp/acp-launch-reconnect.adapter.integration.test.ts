import { afterAll, expect, test } from "bun:test";
import { createAgyConnection } from "../adapters-v2/agy/agy-connection.adapter.ts";
import { backgroundedCall, TASK } from "./_acp-carried-rows-scene.ts";
import { foldersUnder } from "./_acp-carried-scene.ts";
import { taskRowId } from "./_acp-fake.ts";
import { agyLogIn } from "./_acp-fake-agy-control.adapter.ts";
import { attributedPid } from "./_acp-launch-attribution.ts";
import { commandEnd, commandRun } from "./_acp-launch-session-scene.ts";
import {
  commandAllowedBySession,
  commandCall,
  launchesIn,
  recorded,
  STEP,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import {
  COMMAND,
  CONVERSATION,
  inReconnectScene,
  OPEN_CALL,
  type ReconnectScene,
  runtimeEnvOf,
} from "./_acp-reconnect-scene.ts";
import { startedUnder } from "./_acp-reconnect-shells.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgyNews, JsonRecord } from "./acp.types.ts";
import { processAgyChildren } from "./acp-agy-children.adapter.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { arrayField } from "./acp-json.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * `agy` dies with a call announced whose end never arrives, and the conversation is resumed under the same id. What the
 * dead connection's hook announced stays with that connection: each of the resumed one's calls is bound to its own
 * shell, whether `agy` answers it as a task, ends it, or says nothing before the shell reads; a shell the dead `agy`
 * started late never reads the new connection's records; and an attribution alone never stops a process.
 */

const OLD_CALL = "call-a";
const LATER_CALL = "call-c";
const REPLACED_TEST_MS = 30_000;

// A test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

async function folderExists(witness: LaunchWitness): Promise<boolean> {
  return await Bun.file(`${witness.dir}/.agents/hooks.json`).exists();
}

/** The first connection's call is announced and its `agy` killed before any shell read it: no end of the call comes. */
async function firstConnectionLost(scene: ReconnectScene): Promise<{ old: LaunchWitness; shim: string }> {
  await scene.begin("first");
  const [old] = scene.witnesses;
  if (old === undefined) {
    throw new Error("the first connection never started");
  }
  await commandAllowedBySession(old, commandCall(OLD_CALL, COMMAND, CONVERSATION));
  const shim = await Bun.file(`${old.binDir}/bash`).text();
  scene.crashAgy(0);
  await waitFor(
    async () => !(await folderExists(old)),
    "the dead connection's folder go",
    () => scene.isOver(),
  );
  return { old, shim };
}

/** The conversation resumed on a second connection, whose turn is open on a call its hook has not yet announced. */
async function resumedConnection(
  scene: ReconnectScene,
): Promise<{ old: LaunchWitness; shim: string; next: LaunchWitness }> {
  const { old, shim } = await firstConnectionLost(scene);
  await scene.begin("second");
  scene.agySays(commandRun(OPEN_CALL, COMMAND));
  const [, next] = scene.witnesses;
  if (next === undefined) {
    throw new Error("no witness for the second connection");
  }
  if (next.dir === old.dir) {
    throw new Error("the second connection was given the dead one's folder");
  }
  const opened = (await agyLogIn(scene.root)).findLast((entry) => entry.event === "started");
  if (!arrayField(opened, "args").includes("--conversation")) {
    throw new Error("the conversation was not resumed");
  }
  await waitUntil(
    () => scene.emitted.some((line) => line.subtype === "task_started" && line.tool_use_id === OPEN_CALL),
    "the resumed turn's call",
  );
  return { old, shim, next };
}

test(
  "a resumed call's shell is stopped through its own connection",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shim, next } = await resumedConnection(scene);
        const line = await commandAllowedBySession(next, commandCall(OPEN_CALL, COMMAND, CONVERSATION));
        // A shell of the dead `agy`, started after the new call was announced, finds nothing of the new connection's.
        const late = startedUnder(old, started, { command: line, loadedShim: shim });
        await waitReady(late);
        expect(attributedPid(next, OPEN_CALL)).toBeUndefined();
        const resumed = startedUnder(next, started, { command: line });
        await waitReady(resumed);
        await recorded(next, OPEN_CALL);
        expect(attributedPid(next, OPEN_CALL)).toBe(resumed.pid);
        expect(await scene.stop(taskRowId(scene.emitted, OPEN_CALL))).toMatchObject({
          response: { subtype: "success" },
        });
        await resumed.exited;
        expect(resumed.signalCode).toBe("SIGTERM");
      } finally {
        endEach(started);
      }
    });
  },
  REPLACED_TEST_MS,
);

/** What the witness says of a call and the shell that ran its line, as the test read them. */
interface Bound {
  readonly attributed: number | undefined;
  readonly shell: number;
}

/**
 * The resumed call is announced and `agy` answers it before its shell has read anything; the shell then reads, and so
 * does a later call's.
 */
async function answeredBeforeItsShellReads(
  answer: AgyNews,
  isHeard: (line: JsonRecord) => boolean,
): Promise<{ readonly call: Bound; readonly later: Bound; readonly names: readonly string[] }> {
  let result: Awaited<ReturnType<typeof answeredBeforeItsShellReads>> | undefined;
  await inReconnectScene(async (scene) => {
    const started: End[] = [];
    try {
      const { next } = await resumedConnection(scene);
      const line = await commandAllowedBySession(next, commandCall(OPEN_CALL, COMMAND, CONVERSATION));
      scene.agySays(answer);
      await waitUntil(() => scene.emitted.some(isHeard), "the session to hear the answer");
      const resumed = startedUnder(next, started, { command: line });
      await waitReady(resumed);
      await recorded(next, OPEN_CALL);
      const later = await commandAllowedBySession(next, {
        ...commandCall(LATER_CALL, COMMAND, CONVERSATION),
        stepIdx: STEP + 1,
      });
      const second = startedUnder(next, started, { command: later });
      await waitReady(second);
      await recorded(next, LATER_CALL);
      result = {
        call: { attributed: attributedPid(next, OPEN_CALL), shell: resumed.pid },
        later: { attributed: attributedPid(next, LATER_CALL), shell: second.pid },
        names: launchesIn(next, OPEN_CALL, TASK),
      };
    } finally {
      endEach(started);
    }
  });
  if (result === undefined) {
    throw new Error("the scene ended before the calls were read");
  }
  return result;
}

test(
  "a resumed call answered as a task before its shell reads is still bound to that shell, and a later call is too",
  async () => {
    const bound = await answeredBeforeItsShellReads(
      backgroundedCall(),
      (line) => line.subtype === "task_started" && line.tool_use_id === TASK,
    );
    expect(bound.call.attributed).toBe(bound.call.shell);
    expect(bound.names).toEqual([OPEN_CALL, TASK].toSorted());
    expect(bound.later.attributed).toBe(bound.later.shell);
  },
  REPLACED_TEST_MS,
);

test(
  "a resumed call that ended before its shell reads is still bound to that shell, and a later call is too",
  async () => {
    const bound = await answeredBeforeItsShellReads(
      commandEnd(OPEN_CALL, "done"),
      (line) => line.subtype === "task_notification" && line.tool_use_id === OPEN_CALL,
    );
    expect(bound.call.attributed).toBe(bound.call.shell);
    expect(bound.names).toEqual([OPEN_CALL, TASK].toSorted());
    expect(bound.later.attributed).toBe(bound.later.shell);
  },
  REPLACED_TEST_MS,
);

/** The launch witness folders left for a translator given the runtime folder `root`, by name. */
async function foldersLeftIn(root: string): Promise<readonly string[]> {
  const names = await Array.fromAsync(
    new Bun.Glob("seatd-pipe-launches-*").scan({ cwd: foldersUnder(root), onlyFiles: false }),
  );
  // A folder's lease may keep a file beside it, which is not a folder.
  return names.filter((name) => !name.endsWith(".lock"));
}

test("an agy that cannot be started leaves no folder of its connection", async () => {
  const root = `/tmp/acpr.${crypto.randomUUID()}`;
  const endFolder = ownFolder(root);
  try {
    const env = runtimeEnvOf(root);
    const witnesses = createConnectionWitnesses({ env, isScheduleDenied: false, log: (): void => undefined });
    const witness = witnesses.start();
    if (witness === undefined) {
      throw new Error("no witness could be made");
    }
    expect(await foldersLeftIn(root)).toHaveLength(1);
    const agy = createTranslatorAgyState(root, "session");
    const connection = createAgyConnection({
      binary: `${root}/no-such-agy`,
      cwd: root,
      env,
      folders: [],
      witness,
      bindings: launchBindingsOf(witness, (): void => undefined),
      children: processAgyChildren,
      agy,
      log: (): void => undefined,
    });
    const opening = { conversation: undefined, model: undefined, effort: undefined };
    expect((await connection.open(opening)).kind).toBe("failed");
    connection.close();
    // It showed Desktop no command, so nothing of it is kept: the whole folder is gone, not its hook alone.
    expect(await foldersLeftIn(root)).toEqual([]);
  } finally {
    endFolder();
  }
});

test("a process that ends leaves no folder of a connection that showed Desktop no command", async () => {
  const root = `/tmp/acpr.${crypto.randomUUID()}`;
  const endFolder = ownFolder(root);
  try {
    const env = runtimeEnvOf(root);
    const witnesses = createConnectionWitnesses({ env, isScheduleDenied: false, log: (): void => undefined });
    const first = witnesses.start();
    const second = witnesses.start();
    if (first === undefined || second === undefined) {
      throw new Error("no witness could be made");
    }
    expect(first.dir).not.toBe(second.dir);
    expect(await folderExists(first)).toBe(true);
    expect(await foldersLeftIn(root)).toHaveLength(2);
    witnesses.closeAll();
    // What a folder with a command's row keeps instead is held in `acp-carried-takeover.adapter.integration.test.ts`.
    expect(await foldersLeftIn(root)).toEqual([]);
  } finally {
    endFolder();
  }
});
