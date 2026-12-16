import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * A model switch replaces the program, and the replacement is started from the first launch's argv. The permission
 * mode a person set since must come with it: a session moved from bypass to plan stays in plan on its new program.
 */

const SESSION_ID = "cfb182dd-0000-4000-8000-000000000002";
const BYPASS_ARGS = [
  "--input-format",
  "stream-json",
  "--model",
  "claude-sonnet-4-6",
  `--resume=${SESSION_ID}`,
  "--permission-mode",
  "bypassPermissions",
];
const INITIALIZE = '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}';
const SET_PLAN =
  '{"type":"control_request","request_id":"p1","request":{"subtype":"set_permission_mode","mode":"plan"}}';
const SET_TRANSLATOR =
  '{"type":"control_request","request_id":"r1","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const SECOND_LAUNCH = 2;
/** A profile's own spelling of the first launch's bypass. */
const PROFILE_BYPASS = "--dangerously-skip-permissions";

test("a program swapped in after the mode was set to plan starts in plan, not in the launch's bypass", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, BYPASS_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, BYPASS_ARGS), deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");

    host.send(`${SET_PLAN}\n${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "the translator started");
    const [, translator] = host.started;
    expect(translator?.argv.at(-1)).toBe("--permission-mode=plan");
    expect(translator?.argv).not.toContain("bypassPermissions");

    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a program swapped in with no mode set since keeps the mode the session was launched in", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, BYPASS_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, BYPASS_ARGS), deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "the translator started");
    const [, translator] = host.started;
    expect(translator?.argv.slice(-SECOND_LAUNCH)).toEqual(["--permission-mode", "bypassPermissions"]);

    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a mode set since the first launch supersedes that launch's bypass, in whatever flag a profile spells it", async () => {
  const args = BYPASS_ARGS.slice(0, -SECOND_LAUNCH);
  const plan = switchPlan(PROGRAM, args, undefined, {
    firstLaunchBypass: true,
    bypassArgs: [PROFILE_BYPASS],
  });
  await inScene({ pipeSpawn: plan }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, args), deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    expect(host.started[0]?.argv.at(-1)).toBe(PROFILE_BYPASS);

    host.send(`${SET_PLAN}\n${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "the translator started");
    const [, translator] = host.started;
    expect(translator?.argv.at(-1)).toBe("--permission-mode=plan");
    expect(translator?.argv).not.toContain(PROFILE_BYPASS);

    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

/** What a program writes Desktop each time its own mode changes, whoever changed it. */
function modeSaid(mode: string): string {
  return `{"type":"system","subtype":"status","status":null,"permissionMode":"${mode}","session_id":"${SESSION_ID}"}`;
}

test("a program that put itself in plan mode hands plan to its replacement, not the launch's bypass", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, BYPASS_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, BYPASS_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;
    first?.say(modeSaid("plan"));
    await until(() => desktop.seen().includes(modeSaid("plan")), "the program's mode reached Desktop");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "the translator started");
    const [, translator] = host.started;
    expect(translator?.argv.at(-1)).toBe("--permission-mode=plan");
    expect(translator?.argv).not.toContain("bypassPermissions");

    await acceptSwitch(translator, "r1");
    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("the mode a program moved to after Desktop set one is the mode its replacement starts in", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, BYPASS_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, BYPASS_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;
    host.send(`${SET_PLAN}\n`);
    await until(() => first?.read?.join("").includes(SET_PLAN) === true, "the program was told plan");
    // The person approves the plan, and the program leaves plan mode on its own.
    first?.say(modeSaid("acceptEdits"));
    await until(() => desktop.seen().includes(modeSaid("acceptEdits")), "the program's mode reached Desktop");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "the translator started");
    const [, translator] = host.started;
    expect(translator?.argv.at(-1)).toBe("--permission-mode=acceptEdits");

    await acceptSwitch(translator, "r1");
    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a mode Desktop sets after the program said one is the mode its replacement starts in", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, BYPASS_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, BYPASS_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;
    first?.say(modeSaid("acceptEdits"));
    await until(() => desktop.seen().includes(modeSaid("acceptEdits")), "the program's mode reached Desktop");
    host.send(`${SET_PLAN}\n`);
    await until(() => first?.read?.join("").includes(SET_PLAN) === true, "the program was told plan");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "the translator started");
    const [, translator] = host.started;
    expect(translator?.argv.at(-1)).toBe("--permission-mode=plan");

    await acceptSwitch(translator, "r1");
    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a mode the program moves to while it is being stopped for the switch is the mode its replacement starts in", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, BYPASS_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    // This program ends when the test says, not at once on SIGTERM: it has a last word first.
    host.onSignal(() => undefined);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, BYPASS_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => first?.signals.includes("SIGTERM") === true, "the program was told to stop");
    first?.say(modeSaid("plan"));
    await until(() => desktop.seen().includes(modeSaid("plan")), "the program's mode reached Desktop");
    first?.end({ code: undefined, signal: "SIGTERM" });
    await until(() => host.started.length === SECOND_LAUNCH, "the translator started");
    const [, translator] = host.started;
    expect(translator?.argv.at(-1)).toBe("--permission-mode=plan");

    await acceptSwitch(translator, "r1");
    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
