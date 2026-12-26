import { describe, expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { answerDrain } from "./_pipe-clear-scene.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { answerLine, askLine, modesOn, saidLine, toldOf, untilRead } from "./_pipe-mode-scene.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";
import type { PipeRunDeps } from "./pipe-run.types.ts";

/*
 * Words that are no word of the running program. A replaced program's output may still be on its way to Desktop
 * after its replacement started, and Desktop may reuse a request id: an answer the replaced program left behind
 * settles nothing the running program was asked. And a program saying the mode it was launched in says nothing new:
 * its replacement is started on the launch's own arguments, in whatever flag a profile spells its bypass.
 */

const MODE_FLAG = "--permission-mode";
const PROFILE_BYPASS = "--dangerously-skip-permissions";
/** A request no other program is asked again, under the id Desktop then reuses. */
const RECONNECT =
  '{"type":"control_request","request_id":"m1","request":{"subtype":"mcp_reconnect","serverName":"files"}}';
const STALL = '{"type":"assistant","marker":"stall"}';
const SET_NATIVE =
  '{"type":"control_request","request_id":"r2","request":{"subtype":"set_model","model":"claude-fable-5-2"}}';
const SECOND_LAUNCH = 2;
const THIRD_LAUNCH = 3;

interface HeldDesktop {
  readonly deps: PipeRunDeps;
  /** Settles once Desktop's side stopped taking output, at the stall line. */
  readonly held: Promise<void>;
  release(): void;
}

/** Desktop's side of `deps`, which stops taking output at the stall line until released. */
function heldAtStall(deps: PipeRunDeps): HeldDesktop {
  const { desktop } = deps;
  if (desktop === undefined) {
    throw new Error("the scene has no Desktop side");
  }
  const decoder = new TextDecoder();
  const held = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const write = async (bytes: Uint8Array): Promise<void> => {
    if (decoder.decode(bytes).includes(STALL)) {
      held.resolve();
      await released.promise;
    }
    await desktop.write(bytes);
  };
  return { deps: { ...deps, desktop: { ...desktop, write } }, held: held.promise, release: released.resolve };
}

describe("a replaced program's answer still on its way to Desktop", () => {
  test("does not accept the bypass its replacement was asked for under the same id and refused", async () => {
    const args = [...PLAIN_ARGS, `${MODE_FLAG}=default`];
    await inScene({ pipeSpawn: switchPlan(PROGRAM, args) }, async ({ daemon, host, deps }) => {
      wireHost(host);
      const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
      const stalled = heldAtStall(desktop.deps);
      host.send(`${INITIALIZE}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, args), stalled.deps);
      await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
      const [first] = host.started;
      host.send(`${RECONNECT}\n`);
      await untilRead(first, '"m1"');
      // The first program's answer waits behind output Desktop is not taking.
      first?.say(STALL);
      await stalled.held;
      first?.say(answerLine("m1", "success"));

      host.send(`${SET_TRANSLATOR}\n`);
      await until(() => host.started.length === SECOND_LAUNCH, "the replacement started");
      const [, second] = host.started;
      await untilRead(second, '"r1"');
      host.send(`${askLine("m1", "bypassPermissions")}\n`);
      await untilRead(second, '"bypassPermissions"');
      stalled.release();
      await until(
        () => toldOf(desktop.seen(), "m1").length === 1,
        "the first program's answer reached Desktop",
      );
      await acceptSwitch(second, "r1");
      second?.say(answerLine("m1", "error"));
      await until(() => toldOf(desktop.seen(), "m1").length === SECOND_LAUNCH, "the refusal reached Desktop");

      host.send(`${SET_NATIVE}\n`);
      await answerDrain(second);
      await until(() => host.started.length === THIRD_LAUNCH, "the third program started");
      const [, , third] = host.started;
      await acceptSwitch(third, "r2");
      host.close();
      third?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(toldOf(desktop.seen(), "m1")).toEqual(["success", "error"]);
      expect(modesOn(third?.argv ?? [])).not.toContain("bypassPermissions");
    });
  });
});

describe("a program that says the mode it was launched in", () => {
  test("leaves its replacement the first launch's bypass, in the flag the profile spells it", async () => {
    const plan = switchPlan(PROGRAM, PLAIN_ARGS, undefined, {
      firstLaunchBypass: true,
      bypassArgs: [PROFILE_BYPASS],
    });
    await inScene({ pipeSpawn: plan }, async ({ daemon, host, deps }) => {
      wireHost(host);
      const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
      host.send(`${INITIALIZE}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
      await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
      host.started[0]?.say(saidLine("bypassPermissions"));
      await until(() => desktop.seen().includes(saidLine("bypassPermissions")), "the mode reached Desktop");

      host.send(`${SET_TRANSLATOR}\n`);
      await until(() => host.started.length === SECOND_LAUNCH, "the replacement started");
      const [, next] = host.started;
      await acceptSwitch(next, "r1");
      host.close();
      next?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(next?.argv).toContain(PROFILE_BYPASS);
      expect(modesOn(next?.argv ?? [])).toEqual([]);
    });
  });
});
