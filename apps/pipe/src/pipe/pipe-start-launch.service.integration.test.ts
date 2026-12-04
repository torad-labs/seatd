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

test("a session asked for on a Gemini model starts on its translator, and its brief reaches that one program once", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: NEON });
  const started = await startChild(store, desktopArgs({ model: FABLE_LAUNCH }));

  expect(started.argv).toContain(TRANSLATOR);
  expect(started.argv).toContain("--acp");
  expect(modelOf(started.argv)).toBe(NEON);
  expect(started.programs).toBe(1);
  expect(started.read).toBe(`${INITIALIZE}\n${BRIEF}\n`);
  expect(started.askedOfSeatd).toContain(`--model=${NEON}`);
  expect(claimIn(store)).toMatchObject({
    asker: ASKER,
    child: CHILD,
    runsOn: NEON,
    setModel: NEON,
    insteadOf: FABLE,
  });
  expect(kept(store, "a")).toEqual([]);
});

test("a card the user starts minutes after it was proposed comes up on the model asked, on its first turn, with its brief", async () => {
  const store = createMemoryStartRecords();
  leaveCard(store, { model: NEON, madeAtMs: NOW_MS - TEN_MINUTES_MS });
  const started = await startChild(store, desktopArgs({ model: FABLE_LAUNCH }));

  expect(started.argv).toContain("--acp");
  expect(modelOf(started.argv)).toBe(NEON);
  expect(started.programs).toBe(1);
  expect(started.read).toBe(`${INITIALIZE}\n${BRIEF}\n`);
  expect(claimIn(store)).toMatchObject({ asker: ASKER, child: CHILD, runsOn: NEON, setModel: NEON });
  expect(kept(store, "k")).toEqual([]);
});

test("a session asked for on a GPT model from a Gemini session starts on the Codex translator", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: SOL, askerModel: NEON });
  const started = await startChild(store, desktopArgs({ model: NEON_LAUNCH }));

  expect(started.argv).toContain(CODEX_ARGS[0]);
  expect(modelOf(started.argv)).toBe(SOL);
  expect(started.programs).toBe(1);
  expect(started.read).toBe(`${INITIALIZE}\n${BRIEF}\n`);
});

test("a session asked for on a Claude model from a Gemini session starts plain Claude, no translator", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: OPUS, askerModel: NEON });
  const started = await startChild(store, desktopArgs({ model: NEON_LAUNCH }), {
    planned: desktopArgs({ model: OPUS }),
  });

  expect(started.askedOfSeatd).toContain(`--model=${OPUS}`);
  expect(started.argv).not.toContain(TRANSLATOR);
  expect(started.argv).toContain(PROGRAM);
  expect(modelOf(started.argv)).toBe(OPUS);
  expect(started.programs).toBe(1);
});

test("a model asked for with a context-window tag starts with that tag", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: OPUS_TAGGED, askerModel: NEON });
  const started = await startChild(store, desktopArgs({ model: NEON_LAUNCH }), {
    planned: desktopArgs({ model: OPUS_TAGGED }),
  });

  expect(started.askedOfSeatd).toContain(`--model=${OPUS_TAGGED}`);
  expect(modelOf(started.argv)).toBe(OPUS_TAGGED);
  expect(claimIn(store)).toMatchObject({ runsOn: OPUS, setModel: OPUS_TAGGED });
});

test("a model asked for without a tag starts without one, whatever tag the asking session's own model had", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: NEON });
  const started = await startChild(store, desktopArgs({ model: FABLE_LAUNCH }));

  expect(modelOf(started.argv)).toBe(NEON);
});

test("an effort asked for is put in place, lowered to the highest the model is allowed", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: CARBON, effort: "max", askerEffort: "xhigh" });
  const started = await startChild(store, desktopArgs({ model: FABLE_LAUNCH, effort: "xhigh" }));

  expect(modelOf(started.argv)).toBe(CARBON);
  expect(effortOf(started.argv)).toBe(CARBON_MAX_EFFORT);
  expect(claimIn(store)).toMatchObject({ setEffort: CARBON_MAX_EFFORT });
});

test("a session whose asker is not in bypass permissions mode keeps Desktop's model, and its claim says why", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: NEON, canApply: false });
  const started = await startChild(store, desktopArgs({ model: FABLE_LAUNCH }));

  expect(modelOf(started.argv)).toBe(FABLE_LAUNCH);
  expect(claimIn(store)).toMatchObject({ runsOn: FABLE, canApply: false });
});

test("what is addressed to a session is taken by its first launch only", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: NEON });
  const first = await startChild(store, desktopArgs({ model: FABLE_LAUNCH }));
  leaveAddressed(store, { model: SOL });
  const second = await startChild(store, desktopArgs({ model: FABLE_LAUNCH }));

  expect(modelOf(first.argv)).toBe(NEON);
  expect(modelOf(second.argv)).toBe(FABLE_LAUNCH);
});

test("a record past its time is not taken, and is removed", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: NEON, expiresAtMs: NOW_MS - 1 });
  const started = await startChild(store, desktopArgs({ model: FABLE_LAUNCH }));

  expect(modelOf(started.argv)).toBe(FABLE_LAUNCH);
  expect(kept(store, "a")).toEqual([]);
});

test("a session that resumes has had its first turn, and starts as Desktop launched it", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: NEON });
  const resumed = desktopArgs({
    model: FABLE_LAUNCH,
    more: ["--resume=cfb182dd-0000-4000-8000-000000000001"],
  });
  const started = await startChild(store, resumed);

  expect(modelOf(started.argv)).toBe(FABLE_LAUNCH);
  expect(kept(store, "a")).toHaveLength(1);
});

test("a model the launch's own picker does not list is not put on the launch, whatever a record says", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: "claude-nonsense-9" });
  const started = await startChild(store, desktopArgs({ model: FABLE_LAUNCH }));

  expect(modelOf(started.argv)).toBe(FABLE_LAUNCH);
});

test("an effort that is not one of Desktop's levels is not put on the launch, whatever a record says", async () => {
  const store = createMemoryStartRecords();
  leaveAddressed(store, { model: NEON, effort: "ultra --dangerously" });
  const started = await startChild(store, desktopArgs({ model: FABLE_LAUNCH }));

  expect(modelOf(started.argv)).toBe(NEON);
  expect(effortOf(started.argv)).toBe("high");
});
