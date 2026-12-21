import type { JsonObject } from "@seatd/protocol/json-value.types";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { answerLine, askLine, modesOn, saidLine, toldOf, untilRead } from "./_pipe-mode-scene.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { desktopControl, SESSION_SERVER, startCall } from "./_pipe-start-gate-scene.ts";
import { ASKER, desktopArgs, kept, NOW_MS, OPUS, SWITCHES } from "./_pipe-start-scene.ts";
import { callsOn } from "./_pipe-start-seen.ts";
import { acceptSwitch, cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { INITIALIZE } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";
import type { PipeRunDeps } from "./pipe-run.types.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";

/*
 * A Desktop pipe seat driven through its whole launcher, for what its permission mode comes to and whether the
 * session's `start_session` calls are applied at its own word. The seat answers both from one watch
 * (`pipe-mode-watch.service.ts`), so each case can read the mode a replacement was really started in beside the word
 * the gate kept for it.
 *
 * Desktop's side can be held at a stall line, so a program's output is still draining when its replacement starts.
 */

/** The line a program writes to have Desktop's side stop taking its output, until the case releases it. */
const STALL = '{"type":"assistant","marker":"stall"}';
const SECOND_LAUNCH = 2;

interface GateModeSeat {
  readonly host: Host;
  /** Every line Desktop was handed. */
  seen(): readonly string[];
  /** The newest program the launcher started. */
  program(): FakeProcess | undefined;
  /** Desktop asks the running program for `mode` under `id`, and waits until the program has read it. */
  ask(id: string, mode: string): Promise<void>;
  /** Desktop sends a request of another kind under `id`, such as a context-usage read. */
  other(id: string, request: JsonObject): Promise<void>;
  /** The program answers `id`, and the case waits until Desktop was handed that answer. */
  answer(id: string, answer: "success" | "error"): Promise<void>;
  /** The program says the mode it is in now. */
  says(mode: string): Promise<void>;
  /** Desktop stops taking the program's output from here until `release`. */
  stall(): Promise<void>;
  /** The program writes `line` while Desktop's side is held: it drains only once released. */
  queue(line: string): void;
  /** Desktop takes output again; `awaited` is a request id whose answer the case waits to be handed. */
  release(awaited?: string): Promise<void>;
  /** Desktop sets `model`, which starts a replacement; gives it once it has read the switch request. */
  switchTo(id: string, model: string): Promise<FakeProcess | undefined>;
  /** The program accepts the switch request `id`. */
  accepts(id: string): Promise<void>;
  /** The modes named on the newest program's own argv: the mode it is really running in. */
  startedIn(): readonly string[];
  /** The program calls `start_session`; gives whether the launcher kept it to apply at the session's own word. */
  canApply(): Promise<boolean>;
}

interface HeldDesktop {
  readonly deps: PipeRunDeps;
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

interface SeatLaunch {
  readonly model: string;
  /** The mode the launch names; none leaves it off the argv. */
  readonly mode?: string | undefined;
  /** A profile's own bypass arguments, for a first launch whose bypass the profile spells. */
  readonly bypassArgs?: readonly string[] | undefined;
  /** Whether the seat has model switches at all: without them one program runs for the seat's whole life. */
  readonly hasSwitches?: boolean | undefined;
}

function argsOf(launch: SeatLaunch): readonly string[] {
  const plain = desktopArgs({ model: launch.model }).filter((arg) => !arg.startsWith("--permission-mode="));
  if (launch.mode === undefined) {
    return plain;
  }
  return [...plain, `--permission-mode=${launch.mode}`];
}

function seatOf(input: {
  readonly host: Host;
  seen(): readonly string[];
  readonly stalled: HeldDesktop;
  readonly store: ReturnType<typeof createMemoryStartRecords>;
}): GateModeSeat {
  const { host, seen, stalled, store } = input;
  const newest = (): FakeProcess | undefined => host.started.at(-1);
  const toDesktop = async (id: string, answers: number): Promise<void> => {
    await until(() => toldOf(seen(), id).length === answers, `Desktop was handed answer ${answers} of ${id}`);
  };
  const sent = async (line: string, read: string): Promise<void> => {
    host.send(`${line}\n`);
    await untilRead(newest(), read);
  };
  return {
    host,
    seen,
    program: newest,
    ask: (id: string, mode: string): Promise<void> => sent(askLine(id, mode), `"${mode}"`),
    other: (id: string, request: JsonObject): Promise<void> => sent(desktopControl(id, request), `"${id}"`),
    answer: async (id: string, answer: "success" | "error"): Promise<void> => {
      const answers = toldOf(seen(), id).length;
      newest()?.say(answerLine(id, answer));
      await toDesktop(id, answers + 1);
    },
    says: async (mode: string): Promise<void> => {
      newest()?.say(saidLine(mode));
      await until(() => seen().includes(saidLine(mode)), `the program's ${mode} reached Desktop`);
    },
    stall: async (): Promise<void> => {
      newest()?.say(STALL);
      await stalled.held;
    },
    queue: (line: string): void => newest()?.say(line),
    release: async (awaited?: string): Promise<void> => {
      stalled.release();
      if (awaited !== undefined) {
        await toDesktop(awaited, 1);
      }
    },
    switchTo: async (id: string, model: string): Promise<FakeProcess | undefined> => {
      host.send(`${desktopControl(id, { subtype: "set_model", model })}\n`);
      await until(() => host.started.length >= SECOND_LAUNCH, "the replacement started");
      await untilRead(newest(), `"${id}"`);
      return newest();
    },
    accepts: (id: string): Promise<void> => acceptSwitch(newest(), id),
    startedIn: (): readonly string[] => modesOn(newest()?.argv ?? []),
    canApply: async (): Promise<boolean> => {
      const calls = callsOn(seen(), SESSION_SERVER).length;
      newest()?.say(startCall("ask-1", { model: OPUS }));
      await until(() => callsOn(seen(), SESSION_SERVER).length === calls + 1, "Desktop read the start call");
      return kept(store, "n")[0]?.canApply === true;
    },
  };
}

/** The seat's model switches: a seat without them runs one program for its whole life. */
function switchesOf(launch: SeatLaunch): readonly JsonObject[] {
  if (launch.hasSwitches === false) {
    return [];
  }
  return SWITCHES;
}

/** The profile's own bypass arguments, for a first launch whose bypass the profile spells. */
function profileOf(launch: SeatLaunch): JsonObject {
  const { bypassArgs } = launch;
  if (bypassArgs === undefined) {
    return {};
  }
  return { firstLaunchBypass: true, bypassArgs: [...bypassArgs] };
}

/**
 * Runs `play` against a seat launched as `launch` describes, then ends the newest program. The launcher must end
 * cleanly. A program it replaced exits on SIGTERM, so a case can switch without answering for the program before.
 */
async function inGateModeSeat(
  launch: SeatLaunch,
  play: (seat: GateModeSeat) => Promise<void>,
): Promise<void> {
  const args = argsOf(launch);
  const store = createMemoryStartRecords();
  const plan = switchPlan(PROGRAM, args, { modelSwitches: switchesOf(launch) }, profileOf(launch));
  await inScene({ pipeSpawn: plan }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: ASKER, bridge: pipeBindings.process.desktop });
    const stalled = heldAtStall({ ...desktop.deps, startRecords: store, now: (): number => NOW_MS });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, args), stalled.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "the seat started");
    await play(seatOf({ host, seen: (): readonly string[] => desktop.seen(), stalled, store }));
    host.close();
    host.started.at(-1)?.end({ code: 0, signal: undefined });
    if ((await running) !== 0) {
      throw new Error("the launcher did not end cleanly");
    }
  });
}

export type { GateModeSeat };
export { inGateModeSeat };
