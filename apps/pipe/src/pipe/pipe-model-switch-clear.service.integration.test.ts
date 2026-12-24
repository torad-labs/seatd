import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { answerDrain } from "./_pipe-clear-scene.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, SCOPE, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, PLAIN_ARGS, SESSION_ID, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * A model switch continues the conversation the session is on when it switches, not the one it was launched on
 * (32-pipe-seats.md section 2.1). After a `/clear` the program moves to a new conversation and says so in its session
 * record; the program swapped in resumes that one, as does a rollback and every later swap.
 */

const CLEARED_ID = "cfb182dd-0000-4000-8000-0000000000c1";
const SECOND_CLEARED_ID = "cfb182dd-0000-4000-8000-0000000000c2";
const FRESH_ARGS: readonly string[] = ["--output-format", "stream-json", "--model", "claude-opus-5-5"];
const SET_PLAIN =
  '{"type":"control_request","request_id":"r2","request":{"subtype":"set_model","model":"claude-opus-5-5"}}';
const SET_TRANSLATOR_AGAIN =
  '{"type":"control_request","request_id":"r3","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-carbon"}}';
const REPLACEMENT_FAIL_EXIT = 4;
const SECOND_LAUNCH = 2;
const THIRD_LAUNCH = 3;
const FOURTH_LAUNCH = 4;

function initFrame(sessionId: string): string {
  return `{"type":"system","subtype":"init","session_id":"${sessionId}"}`;
}

function resumedBy(argv: readonly string[] | undefined): readonly string[] {
  return (argv ?? []).filter((arg) => arg.startsWith("--resume") || arg.startsWith("--session-id"));
}
test("the latest readable session record survives a round trip or a rollback with no newer record", async () => {
  for (const [conversation, fail] of [
    [SESSION_ID, false],
    [CLEARED_ID, false],
    [CLEARED_ID, true],
  ] as const) {
    const label = `${conversation}, rollback: ${fail}`;
    await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
      wireHost(host);
      if (fail) {
        host.onStart((proc, index) => {
          if (index === 1) {
            proc.end({ code: REPLACEMENT_FAIL_EXIT, signal: undefined });
            return;
          }
          proc.moveTo(SCOPE);
        });
      }
      host.send(`${INITIALIZE}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), deps);
      await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
      const [first] = host.started;
      if (first !== undefined) {
        host.setSessionId(first.pid, conversation);
      }
      host.send(`${SET_TRANSLATOR}\n`);
      if (!fail) {
        await until(() => host.started.length === SECOND_LAUNCH, "swapped to translator");
        host.send(`${SET_PLAIN}\n`);
      }
      await until(() => host.started.length === THIRD_LAUNCH, "back to plain Claude");
      const [, translator, plain] = host.started;
      expect(resumedBy(translator?.argv), label).toEqual([`--resume=${conversation}`]);
      expect(resumedBy(plain?.argv), label).toEqual([`--resume=${conversation}`]);
      expect(plain?.argv, label).toContain(PROGRAM);
      plain?.end({ code: 0, signal: undefined });
      expect(await running, label).toBe(0);
    });
  }
});

test("a clear wins whether the new init or the updated session record arrives first", async () => {
  for (const [args, isInitFirst] of [
    [PLAIN_ARGS, true],
    [FRESH_ARGS, true],
    [FRESH_ARGS, false],
  ] as const) {
    const label = `${args.join(" ")}, init first: ${isInitFirst}`;
    await inScene({ pipeSpawn: switchPlan(PROGRAM, args) }, async ({ daemon, host, deps }) => {
      wireHost(host);
      const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
      host.send(`${INITIALIZE}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, args), desktop.deps);
      await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
      const [first] = host.started;
      if (first !== undefined) {
        if (isInitFirst) {
          host.setSessionId(first.pid, SESSION_ID);
          first.say(initFrame(SESSION_ID));
          first.say(initFrame(CLEARED_ID));
        } else {
          first.say(initFrame(SESSION_ID));
          host.setSessionId(first.pid, CLEARED_ID);
        }
      }
      let observed = SESSION_ID;
      if (isInitFirst) {
        observed = CLEARED_ID;
      }
      await until(() => desktop.seen().some((line) => line.includes(observed)), label);

      host.send(`${SET_TRANSLATOR}\n`);
      await until(() => host.started.length === SECOND_LAUNCH, "swapped");
      const [, translator] = host.started;
      expect(resumedBy(translator?.argv), label).toEqual([`--resume=${CLEARED_ID}`]);
      await acceptSwitch(translator, "r1");
      translator?.end({ code: 0, signal: undefined });
      expect(await running, label).toBe(0);
    });
  }
});

test("multiple clears across model swaps always resume the newest conversation", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    host.started[0]?.say(initFrame(CLEARED_ID));
    await until(() => desktop.seen().some((line) => line.includes(CLEARED_ID)), "first clear init");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "first swap to translator");
    await acceptSwitch(host.started[1], "r1");
    host.send(`${SET_PLAIN}\n`);
    await answerDrain(host.started[1]);
    await until(() => host.started.length === THIRD_LAUNCH, "swap back to plain Claude");
    host.started[2]?.say(initFrame(SECOND_CLEARED_ID));
    await until(() => desktop.seen().some((line) => line.includes(SECOND_CLEARED_ID)), "second clear init");
    await acceptSwitch(host.started[2], "r2");

    host.send(`${SET_TRANSLATOR_AGAIN}\n`);
    await until(() => host.started.length === FOURTH_LAUNCH, "second swap to translator");
    const [, firstTranslator, plain, secondTranslator] = host.started;
    expect(resumedBy(firstTranslator?.argv)).toEqual([`--resume=${CLEARED_ID}`]);
    expect(resumedBy(plain?.argv)).toEqual([`--resume=${CLEARED_ID}`]);
    expect(resumedBy(secondTranslator?.argv)).toEqual([`--resume=${SECOND_CLEARED_ID}`]);
    await acceptSwitch(secondTranslator, "r3");
    secondTranslator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
