import { afterAll, expect, test } from "bun:test";
import { foldersUnder } from "./_acp-carried-scene.ts";
import { taskRowId, updateEnvelope } from "./_acp-fake.ts";
import { attributedPid } from "./_acp-launch-attribution.ts";
import {
  announcedCommand,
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
import type { JsonRecord } from "./acp.types.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { createBunAcpConnection } from "./acp-channel.adapter.ts";
import { createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * `agy` dies with a call announced whose end never arrives, and the conversation is resumed under the same id. What the
 * dead connection's hook announced stays with that connection: each of the resumed one's calls is bound to its own
 * shell, whether `agy` answers it as a task, ends it, or says nothing before the shell reads; a shell the dead `agy`
 * started late never reads the new connection's records; and an attribution alone never stops a process.
 */

const OLD_CALL = "call-a";
const LATER_CALL = "call-c";
/** The task `agy` makes of the resumed call, which the hook announces at `STEP`. */
const TASK = `${CONVERSATION}/task-${STEP}`;
const REPLACED_TEST_MS = 30_000;

// A test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

async function folderExists(witness: LaunchWitness): Promise<boolean> {
  return await Bun.file(`${witness.dir}/.agents/hooks.json`).exists();
}

/** The first connection's call is announced and its `agy` killed before any shell read it: no end of the call comes. */
async function firstConnectionLost(scene: ReconnectScene): Promise<{ old: LaunchWitness; shim: string }> {
  scene.say("first");
  await waitUntil(() => scene.emitted.some((line) => line.type === "result"), "the first turn's end");
  const [old] = scene.witnesses;
  if (old === undefined || scene.agentsStarted() === 0) {
    throw new Error("the first connection never started");
  }
  await announcedCommand(old, commandCall(OLD_CALL, COMMAND, CONVERSATION));
  const shim = await Bun.file(`${old.binDir}/bash`).text();
  scene.crashAgent(0);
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
  await scene.leaveNextPromptOpen();
  scene.say("second");
  await waitUntil(() => scene.witnesses.length === 2, "the second connection");
  const [, next] = scene.witnesses;
  if (next === undefined) {
    throw new Error("no witness for the second connection");
  }
  if (next.dir === old.dir) {
    throw new Error("the second connection was given the dead one's folder");
  }
  await waitFor(
    async () => (await scene.wire()).includes("session/resume"),
    "the conversation resumed",
    () => scene.isOver(),
  );
  await waitUntil(
    () => scene.emitted.some((line) => line.subtype === "task_started" && line.tool_use_id === OPEN_CALL),
    "the resumed turn's call",
  );
  return { old, shim, next };
}

/** What `agy` says of the resumed call once it has left the command running as the task it names. */
function backgroundedCall(): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: OPEN_CALL,
    status: "completed",
    content: [
      {
        type: "content",
        content: {
          type: "text",
          text: `Tool is running as a background task with task id: ${TASK}\nTask Description: ${COMMAND}`,
        },
      },
    ],
  });
}

/** What `agy` says of the resumed call once it has ended in the foreground. */
function endedCall(): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: OPEN_CALL,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "done" } }],
  });
}

test(
  "a resumed call's shell is stopped through its own connection",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shim, next } = await resumedConnection(scene);
        const line = await announcedCommand(next, commandCall(OPEN_CALL, COMMAND, CONVERSATION));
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
  answer: JsonRecord,
  isHeard: (line: JsonRecord) => boolean,
): Promise<{ readonly call: Bound; readonly later: Bound; readonly names: readonly string[] }> {
  let result: Awaited<ReturnType<typeof answeredBeforeItsShellReads>> | undefined;
  await inReconnectScene(async (scene) => {
    const started: End[] = [];
    try {
      const { next } = await resumedConnection(scene);
      const line = await announcedCommand(next, commandCall(OPEN_CALL, COMMAND, CONVERSATION));
      await scene.agentSays(answer);
      await waitUntil(() => scene.emitted.some(isHeard), "the session to hear the answer");
      const resumed = startedUnder(next, started, { command: line });
      await waitReady(resumed);
      await recorded(next, OPEN_CALL);
      const later = await announcedCommand(next, {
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
      endedCall(),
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

test("an agent that cannot be started leaves no folder of its connection", async () => {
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
    const bridge = parseAcpBridgeConfig(["--acp-bin", `${root}/no-such-agent`], root);
    const { connection } = createBunAcpConnection(parseClaudeArgs([]), { bridge, cwd: root, env, witness });
    expect(connection).toBeUndefined();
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
