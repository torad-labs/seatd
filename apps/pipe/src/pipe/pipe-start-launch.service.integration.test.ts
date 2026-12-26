import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import {
  ASKER,
  CARBON,
  CARBON_MAX_EFFORT,
  CHILD,
  CODEX_ARGS,
  claimIn,
  desktopArgs,
  FABLE,
  FABLE_LAUNCH,
  kept,
  leaveAddressed,
  leaveCard,
  NEON,
  NEON_LAUNCH,
  NOW_MS,
  OPUS,
  OPUS_TAGGED,
  SOL,
  SWITCHES,
  TITLE,
} from "./_pipe-start-scene.ts";
import { cliArgv, desktopInputOf, switchPlan, TRANSLATOR, wireHost } from "./_pipe-switch-scene.ts";
import { BRIEF, INITIALIZE } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * A session Claude Desktop starts for a `start_session` call that asked for a model Desktop dropped
 * (32-pipe-seats.md section 2.1), driven through the whole launcher: Desktop launches it on the asking session's
 * model, and its launcher, finding what the call asked addressed to it, starts the program for the model asked
 * instead, before its first turn. Its brief reaches that one program once: nothing is stopped, cleared or sent again.
 */

/** Longer than the 300 seconds the removed repair watched a card for. */
const TEN_MINUTES_MS = 600_000;

interface Started {
  readonly argv: readonly string[];
  readonly read: string;
  readonly programs: number;
  readonly askedOfSeatd: unknown;
  readonly said: readonly string[];
}

/**
 * Starts the new session's launcher as Desktop does, sends it its brief, and answers what it started. `named` is the
 * name Desktop gave the process, and `planned` the arguments seatd's plan carries: the ones it was asked to run.
 */
async function startChild(
  store: StartRecordStore,
  args: readonly string[],
  options: { readonly named?: string; readonly planned?: readonly string[] } = {},
): Promise<Started> {
  let started: Started | undefined;
  const env = Object.fromEntries([["CLAUDE_CODE_SESSION_NAME", options.named ?? TITLE]]);
  await inScene(
    { pipeSpawn: switchPlan(PROGRAM, options.planned ?? args, { modelSwitches: SWITCHES }) },
    async ({ daemon, host, deps, lines }) => {
      wireHost(host);
      const desktop = asDesktop(deps, { session: CHILD, bridge: pipeBindings.process.desktop });
      const childDeps = {
        ...desktop.deps,
        env: { ...desktop.deps.env, ...env },
        startRecords: store,
        now: (): number => NOW_MS,
      };
      host.send(`${INITIALIZE}\n${BRIEF}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, args), childDeps);
      await until(() => host.started.length > 0 && daemon.reports().length > 0, "the program started");
      const [program] = host.started;
      await until(() => program?.read?.join("").endsWith(`${BRIEF}\n`) === true, "the brief reached it");
      started = {
        argv: program?.argv ?? [],
        read: desktopInputOf(program),
        programs: host.started.length,
        askedOfSeatd: daemon.sent("pipeSpawn")[0]?.extraArgs,
        said: [...lines],
      };
      program?.end({ code: 0, signal: undefined });
      await running;
    },
  );
  if (started === undefined) {
    throw new Error("the scene never ran");
  }
  return started;
}

function modelOf(argv: readonly string[]): string | undefined {
  return argv.find((arg) => arg.startsWith("--model="))?.slice("--model=".length);
}

function effortOf(argv: readonly string[]): string | undefined {
  return argv.find((arg) => arg.startsWith("--effort="))?.slice("--effort=".length);
}

test("the first launch routes one brief to the requested provider and claims the same model", async () => {
  for (const [picked, askerModel, model, runsOn, entry] of [
    [FABLE_LAUNCH, FABLE, NEON, NEON, "--agy"],
    [NEON_LAUNCH, NEON, SOL, SOL, CODEX_ARGS[0]],
    [NEON_LAUNCH, NEON, OPUS, OPUS, PROGRAM],
    [NEON_LAUNCH, NEON, OPUS_TAGGED, OPUS, PROGRAM],
  ] as const) {
    const store = createMemoryStartRecords();
    leaveAddressed(store, { model, askerModel });
    const args = desktopArgs({ model: picked });
    const started = await startChild(store, args, {
      ...(entry === PROGRAM && { planned: desktopArgs({ model }) }),
    });
    expect(started.askedOfSeatd, model).toContain(`--model=${model}`);
    expect(started.argv, model).toContain(entry);
    expect(started.argv.includes(TRANSLATOR), model).toBe(entry !== PROGRAM);
    expect(modelOf(started.argv), model).toBe(model);
    expect(started.programs, model).toBe(1);
    expect(started.read, model).toBe(`${INITIALIZE}\n${BRIEF}\n`);
    expect(claimIn(store), model).toMatchObject({
      asker: ASKER,
      child: CHILD,
      runsOn,
      setModel: model,
      insteadOf: askerModel,
    });
    expect(kept(store, "a"), model).toEqual([]);
    // A second launch does not start on a new address: its launcher holds it until the turn that runs is over.
    leaveAddressed(store, { model: SOL });
    const later = await startChild(store, args);
    expect(modelOf(later.argv), model).toBe(picked);
    expect(later.programs, model).toBe(1);
    expect(kept(store, "a"), model).toEqual([]);
  }
});

test("a card the user starts minutes after it was proposed comes up on the model asked, on its first turn, with its brief", async () => {
  const store = createMemoryStartRecords();
  leaveCard(store, { model: NEON, madeAtMs: NOW_MS - TEN_MINUTES_MS });
  const started = await startChild(store, desktopArgs({ model: FABLE_LAUNCH }));

  expect(started.argv).toContain("--agy");
  expect(modelOf(started.argv)).toBe(NEON);
  expect(started.programs).toBe(1);
  expect(started.read).toBe(`${INITIALIZE}\n${BRIEF}\n`);
  expect(claimIn(store)).toMatchObject({ asker: ASKER, child: CHILD, runsOn: NEON, setModel: NEON });
  expect(kept(store, "k")).toEqual([]);
});

test("the model is applied with a capped effort, but never with a non-level argument", async () => {
  for (const [model, effort, askerEffort, runsAt, setEffort] of [
    [CARBON, "max", "xhigh", CARBON_MAX_EFFORT, CARBON_MAX_EFFORT],
    [NEON, "ultra --dangerously", "high", "high", undefined],
  ] as const) {
    const store = createMemoryStartRecords();
    leaveAddressed(store, { model, effort, askerEffort });
    const started = await startChild(store, desktopArgs({ model: FABLE_LAUNCH, effort: askerEffort }));
    expect(modelOf(started.argv), effort).toBe(model);
    expect(effortOf(started.argv), effort).toBe(runsAt);
    expect(started.argv, effort).not.toContain("--dangerously");
    expect(claimIn(store)?.setEffort, effort).toBe(setEffort);
    expect(claimIn(store), effort).toMatchObject({ runsOn: model, runsAt, askedEffort: effort });
  }
});

test("a launch that cannot apply an address keeps Desktop's model and accounts for that record", async () => {
  for (const [why, fields, more, remaining, claimed, runsOn] of [
    ["outside bypass", { model: NEON, canApply: false }, [], 0, false, FABLE],
    ["expired", { model: NEON, expiresAtMs: NOW_MS - 1 }, [], 0, undefined, undefined],
    ["at expiry", { model: NEON, expiresAtMs: NOW_MS }, [], 0, undefined, undefined],
    ["resume", { model: NEON }, ["--resume=cfb182dd-0000-4000-8000-000000000001"], 1, undefined, undefined],
    ["unlisted", { model: "claude-nonsense-9" }, [], 0, true, FABLE],
  ] as const) {
    const store = createMemoryStartRecords();
    leaveAddressed(store, fields);
    const started = await startChild(store, desktopArgs({ model: FABLE_LAUNCH, more }));
    expect(modelOf(started.argv), why).toBe(FABLE_LAUNCH);
    expect(kept(store, "a"), why).toHaveLength(remaining);
    const claim = claimIn(store);
    expect(claim?.canApply, why).toBe(claimed);
    expect(claim?.setModel, why).toBeUndefined();
    expect(claim?.runsOn, why).toBe(runsOn);
  }
});
