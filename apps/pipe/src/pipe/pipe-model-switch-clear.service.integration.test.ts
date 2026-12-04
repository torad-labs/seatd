import { expect, test } from "bun:test";
import { inScene, PROGRAM, SCOPE, until } from "./_pipe-scene.ts";
import { cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { INITIALIZE, PLAIN_ARGS, SESSION_ID, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * A model switch continues the conversation the session is on when it switches, not the one it was launched on
 * (32-pipe-seats.md section 2.1). After a `/clear` the program moves to a new conversation and says so in its session
 * record; the program swapped in resumes that one, as does a rollback and every later swap.
 */

const CLEARED_ID = "cfb182dd-0000-4000-8000-0000000000c1";
const SET_PLAIN =
  '{"type":"control_request","request_id":"r2","request":{"subtype":"set_model","model":"claude-opus-5-5"}}';
const REPLACEMENT_FAIL_EXIT = 4;
const SECOND_LAUNCH = 2;
const THIRD_LAUNCH = 3;

function resumedBy(argv: readonly string[] | undefined): readonly string[] {
  return (argv ?? []).filter((arg) => arg.startsWith("--resume") || arg.startsWith("--session-id"));
}

test("a session cleared onto a new conversation switches model into the new conversation", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;
    if (first !== undefined) {
      host.setSessionId(first.pid, CLEARED_ID);
    }
    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "swapped");
    const [, translator] = host.started;
    expect(resumedBy(translator?.argv)).toEqual([`--resume=${CLEARED_ID}`]);
    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a session still on its launch conversation switches model into that conversation", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;
    if (first !== undefined) {
      host.setSessionId(first.pid, SESSION_ID);
    }
    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "swapped");
    const [, translator] = host.started;
    expect(resumedBy(translator?.argv)).toEqual([`--resume=${SESSION_ID}`]);
    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a program whose conversation cannot be read is switched into the last conversation the launcher knew", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;
    if (first !== undefined) {
      host.setSessionId(first.pid, CLEARED_ID);
    }
    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "swapped to the translator");
    // The translator has written no session record: the conversation it resumed is still the one it is on.
    host.send(`${SET_PLAIN}\n`);
    await until(() => host.started.length === THIRD_LAUNCH, "swapped back to plain Claude");
    const [, translator, plain] = host.started;
    expect(resumedBy(translator?.argv)).toEqual([`--resume=${CLEARED_ID}`]);
    expect(resumedBy(plain?.argv)).toEqual([`--resume=${CLEARED_ID}`]);
    plain?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a cleared session whose switch fails rolls back into the new conversation", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.onStart((proc, index) => {
      if (index === 1) {
        proc.end({ code: REPLACEMENT_FAIL_EXIT, signal: undefined });
        return;
      }
      proc.moveTo(SCOPE);
    });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;
    if (first !== undefined) {
      host.setSessionId(first.pid, CLEARED_ID);
    }
    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === THIRD_LAUNCH, "rolled back");
    const [, failed, rolledBack] = host.started;
    expect(resumedBy(failed?.argv)).toEqual([`--resume=${CLEARED_ID}`]);
    expect(resumedBy(rolledBack?.argv)).toEqual([`--resume=${CLEARED_ID}`]);
    rolledBack?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
