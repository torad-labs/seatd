import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, taken } from "./_acp-carried-scene.ts";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  isProcessRunning,
  recorded,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { startShell } from "./_acp-owned-groups.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * Regression tests for launch hooks and shell shims that fire after their translator dies or after a resumed
 * translator has taken over and removed `.agents/` and `bin/`. Because hooks and shims invoke the surviving on-disk
 * binary directly (not `/proc/<translatorPid>/exe` or a script inside `.agents/`), delayed arrivals still record `v1`
 * identities and a resumed translator can Stop the recovered command.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const RESUMES: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
const PATH_VARIABLE = "PATH";
const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";
const COMMAND = "echo ready; exec sleep 600";

async function announceAndRecordRow(witness: LaunchWitness, callId: string): Promise<string> {
  const announced = await announcedCommand(witness, commandCall(callId, COMMAND));
  const token = launchBindingsOf(witness, (): void => undefined).tokenOf?.(callId);
  if (token === undefined || token === "ambiguous") {
    throw new Error(`expected a single launch binding for ${callId}`);
  }
  witness.noteRow?.({
    rowId: ROW,
    toolUseId: callId,
    launchName: callId,
    launch: token,
    taskType: "local_bash",
    isBackgrounded: true,
    description: COMMAND,
  });
  return announced;
}

test("when a translator is killed between hook announcement and shell shim arrival, the shim still records a v1 arrival and a resumed translator can Stop the command", async () => {
  await inCarriedWorld(async (world) => {
    const dead = await world.process(SESSION);
    const witness = await dead.connect();
    const callId = "call-after-death";
    const announced = await announceAndRecordRow(witness, callId);
    await dead.kill();
    expect(await Bun.file(`${witness.dir}/rows/${ROW}.json`).exists()).toBe(true);
    // A deferred hook firing after translator death still announces cleanly.
    const deferred = await announcedCommand(witness, commandCall("call-deferred-hook", "printf deferred"));
    expect(deferred).toContain("printf deferred");
    const ends: End[] = [];
    try {
      const shell = startShell(ends, ["bash", "-c", announced], {
        env: {
          ...Bun.env,
          [PATH_VARIABLE]: `${witness.binDir}:${Bun.env.PATH ?? ""}`,
          [CONVERSATION_VARIABLE]: CONVERSATION,
        },
      });
      await waitReady(shell);
      await recorded(witness, callId);
      const next = world.translator({ session: { id: SESSION.id, launcher: undefined } });
      await taken(next, RESUMES, ROW);
      expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
      expect(isProcessRunning(shell.pid)).toBe(true);
      const stopped = await next.witnesses.carried.stop(ROW);
      expect(stopped?.outcome).toBe("stopped");
      expect(isProcessRunning(shell.pid)).toBe(false);
    } finally {
      endEach(ends);
    }
  });
});

test("an in-flight shell shim arriving after takeover removed .agents/ and bin/ still records a v1 arrival and lets the resumed translator Stop the command", async () => {
  await inCarriedWorld(async (world) => {
    const dead = await world.process(SESSION);
    const witness = await dead.connect();
    const callId = "call-after-takeover";
    const announced = await announceAndRecordRow(witness, callId);
    // Capture the shim script as an already-started `/bin/sh <witness>/bin/bash` holds it in memory.
    const shimScript = await Bun.file(`${witness.dir}/bin/bash`).text();
    await dead.kill();
    // Resumed translator takes over and deletes `.agents/` and `bin/` BEFORE the shim reaches `--acp-launch-start`.
    const next = world.translator({ session: { id: SESSION.id, launcher: undefined } });
    await taken(next, RESUMES, ROW);
    expect(await Bun.file(`${witness.dir}/.agents/hooks.json`).exists()).toBe(false);
    expect(await Bun.file(`${witness.dir}/bin/bash`).exists()).toBe(false);
    const ends: End[] = [];
    try {
      const shell = startShell(ends, ["sh", "-c", shimScript, "bash", "-c", announced], {
        env: {
          ...Bun.env,
          [PATH_VARIABLE]: `${witness.binDir}:${Bun.env.PATH ?? ""}`,
          [CONVERSATION_VARIABLE]: CONVERSATION,
        },
      });
      await waitReady(shell);
      await recorded(witness, callId);
      expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
      expect(isProcessRunning(shell.pid)).toBe(true);
      const stopped = await next.witnesses.carried.stop(ROW);
      expect(stopped?.outcome).toBe("stopped");
      expect(isProcessRunning(shell.pid)).toBe(false);
    } finally {
      endEach(ends);
    }
  });
});
