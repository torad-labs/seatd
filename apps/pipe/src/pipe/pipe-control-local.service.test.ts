import { expect, test } from "bun:test";
import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { outputOf } from "./_pipe-desktop.ts";
import { createPipeControl, PIPE_FALLBACK_NOTE, type PipeControlRunner } from "./pipe-control.service.ts";
import { createModelSwitchController } from "./pipe-model-switch.service.ts";
import type { ChildStartedOptions } from "./pipe-model-switch-swap.service.ts";
import { createOpenTurnWatch, type OpenTurnWatch } from "./pipe-open-turn.service.ts";
import { createRelay, type RelaySink } from "./pipe-relay.service.ts";
import type { ChildExit, ModelSwitchDeps, PipeChild, Registration } from "./pipe-run.types.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const FIRST_PID = 101;
const SECOND_PID = 202;
const ROLLBACK_PID = 303;
const PIPE_TIMEOUT_MS = 5000;
const SETTLE_WAIT_MS = 20;

interface FakeSpawnedChild {
  readonly child: PipeChild;
  readonly input: RelaySink;
  readonly stdinLines: string[];
  say(line: string): void;
  exit(code?: number): void;
}

function makeFakeChild(pid: number): FakeSpawnedChild {
  const stdinLines: string[] = [];
  const exited = Promise.withResolvers<ChildExit>();
  const out = outputOf(true);
  const input: RelaySink = {
    write: (bytes: Uint8Array): void => {
      for (const line of DECODER.decode(bytes).split("\n")) {
        if (line.length > 0) {
          stdinLines.push(line);
        }
      }
    },
    end: (): void => undefined,
  };
  const child: PipeChild = {
    pid,
    input,
    output: out.output,
    exited: exited.promise,
    signal: (): void => {
      out.close();
      exited.resolve({ code: 0, signal: undefined });
    },
  };
  return {
    child,
    input,
    stdinLines,
    say: (line: string): void => out.say(line),
    exit: (code = 0): void => {
      out.close();
      exited.resolve({ code, signal: undefined });
    },
  };
}

function openCallerStream(lines: readonly string[]): {
  readonly stream: AsyncIterable<Uint8Array>;
  close(): void;
} {
  let close = (): void => undefined;
  const done = new Promise<void>((resolve) => {
    close = resolve;
  });
  return {
    stream: {
      async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
        for (const line of lines) {
          yield ENCODER.encode(`${line}\n`);
        }
        await done;
      },
    },
    close,
  };
}

function initLine(requestId: string): string {
  return JSON.stringify({
    type: "control_request",
    ...pipeBindings.process.desktop.startSession.wireObject([["request_id", requestId]]),
    request: { subtype: "initialize" },
  });
}

function okResponseLine(requestId: string): string {
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      ...pipeBindings.process.desktop.startSession.wireObject([["request_id", requestId]]),
      response: {},
    },
  });
}

function makeLocalRegistration(): { readonly plan: PipeSpawnResult; readonly registration: Registration } {
  const plan: PipeSpawnResult = {
    seat: "desk",
    token: "tok",
    argv: ["/usr/bin/claude", "--resume", "sess-1"],
    env: {},
    scope: undefined,
    modelSwitch: { prefix: "claude-antigravity--", translator: "acp", standInFlag: "--acp" },
    modelSwitches: [{ prefix: "claude-antigravity--", translator: "acp", standInFlag: "--acp" }],
  };
  const registration: Registration = {
    plan,
    executable: "/usr/bin/claude",
    args: ["--resume", "sess-1"],
    group: undefined,
    root: undefined,
    hostSession: "local_sole",
    client: undefined,
    pid: FIRST_PID,
    isDone: false,
    isOutageSaid: false,
    hasReplaced: false,
  };
  return { plan, registration };
}

function makeLocalDeps(start: (argv: readonly string[]) => PipeChild): ModelSwitchDeps {
  return {
    self: () => ({ path: "/usr/bin/seatd-pipe", leadingArgs: [] }),
    cwd: "/tmp",
    env: {},
    err: (): void => undefined,
    sleep: (): Promise<void> => Promise.resolve(),
    start,
    hasTranscript: (): Promise<boolean> => Promise.resolve(true),
    membershipOf: () => "inside",
    sessionIdOfPid: (): Promise<string> => Promise.resolve("sess-1"),
  };
}

interface LocalPipeScene {
  readonly first: FakeSpawnedChild;
  readonly toDesktop: string[];
  readonly openTurn: OpenTurnWatch;
  readonly control: PipeControlRunner;
  finish(activeChild: FakeSpawnedChild): Promise<void>;
}

async function createLocalScene(options: {
  readonly callerLines: readonly string[];
  readonly uuid: string;
  start(argv: readonly string[]): PipeChild;
}): Promise<LocalPipeScene> {
  const first = makeFakeChild(FIRST_PID);
  const toDesktop: string[] = [];
  const { plan, registration } = makeLocalRegistration();
  let openTurnRef: OpenTurnWatch | undefined;
  const stdout = createStdoutRelay(
    (bytes: Uint8Array): void => {
      for (const line of DECODER.decode(bytes).split("\n")) {
        if (line.length > 0) {
          toDesktop.push(line);
        }
      }
    },
    { onLine: (line: string): void => openTurnRef?.onChildLine(line) },
  );
  const openTurn = createOpenTurnWatch(stdout, { frames: pipeBindings.process.desktop.frames });
  openTurnRef = openTurn;
  openTurn.attach(first.child);
  const controller = createModelSwitchController({
    deps: makeLocalDeps(options.start),
    plan,
    executable: "/usr/bin/claude",
    args: ["--resume", "sess-1"],
    registration,
    firstChild: first.child,
    firstChildArgv: ["/usr/bin/claude", "--resume", "sess-1"],
    isStdoutRelayed: true,
    onChildStarted: (child: PipeChild, startedOptions?: ChildStartedOptions): void =>
      openTurn.attach(child, startedOptions),
    openTurn,
    stdoutRelay: stdout,
  });
  controller.allowSwaps();
  const relay = createRelay(first.input, controller.relayOptions);
  const caller = openCallerStream(options.callerLines);
  const pumpDone = relay.pump(caller.stream);
  await Bun.sleep(SETTLE_WAIT_MS);
  const control = createPipeControl({
    relay,
    stdout,
    openTurn,
    pipeTimeoutMs: PIPE_TIMEOUT_MS,
    uuid: (): string => options.uuid,
  });
  return {
    first,
    toDesktop,
    openTurn,
    control,
    finish: async (activeChild: FakeSpawnedChild): Promise<void> => {
      caller.close();
      activeChild.exit(0);
      await pumpDone;
    },
  };
}

test("pipeSetModel holds while turn is open, swaps cross-harness on idle, and absorbs response", async () => {
  const second = makeFakeChild(SECOND_PID);
  const startedArgvs: (readonly string[])[] = [];
  const scene = await createLocalScene({
    callerLines: [
      initLine("init-1"),
      JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
    ],
    uuid: "swap-1",
    start: (argv: readonly string[]): PipeChild => {
      startedArgvs.push(argv);
      return second.child;
    },
  });
  expect(scene.openTurn.isTurnOpen()).toBe(true);
  const switching = scene.control.execute({
    id: "ctrl-swap",
    kind: "pipeSetModel",
    model: "claude-antigravity--gem-4-carbon",
  });
  await Bun.sleep(SETTLE_WAIT_MS);
  expect(startedArgvs).toHaveLength(0);

  scene.first.say(JSON.stringify({ type: "result", subtype: "success" }));
  await Bun.sleep(SETTLE_WAIT_MS);
  expect(startedArgvs).toHaveLength(1);
  expect(startedArgvs[0]).toContain("--acp=/usr/bin/claude");
  expect(startedArgvs[0]).toContain("--model=claude-antigravity--gem-4-carbon");
  expect(second.stdinLines.some((line) => line.includes("seatd-pipe-set-model-swap-1"))).toBe(true);

  second.say(okResponseLine("seatd-pipe-set-model-swap-1"));
  expect(await switching).toEqual({ id: "ctrl-swap", ok: true, via: "pipe", note: PIPE_FALLBACK_NOTE });
  expect(scene.toDesktop.some((line) => line.includes("seatd-pipe-set-model-swap-1"))).toBe(false);
  await scene.finish(second);
});

test("pipeSetModel passes same-harness set_model to current child and absorbs response", async () => {
  const scene = await createLocalScene({
    callerLines: [initLine("init-s")],
    uuid: "same-1",
    start: (): PipeChild => {
      throw new Error("should not swap for same-harness model");
    },
  });
  const pending = scene.control.execute({
    id: "ctrl-same",
    kind: "pipeSetModel",
    model: "claude-sonnet-4-6",
  });
  await Bun.sleep(SETTLE_WAIT_MS);
  expect(scene.first.stdinLines.some((line) => line.includes("seatd-pipe-set-model-same-1"))).toBe(true);
  scene.first.say(okResponseLine("seatd-pipe-set-model-same-1"));
  expect(await pending).toEqual({ id: "ctrl-same", ok: true, via: "pipe", note: PIPE_FALLBACK_NOTE });
  expect(scene.toDesktop.some((line) => line.includes("seatd-pipe-set-model-same-1"))).toBe(false);
  await scene.finish(scene.first);
});

test("pipeSetModel absorbs rollback control_response(error) when cross-harness swap fails", async () => {
  const rolledBack = makeFakeChild(ROLLBACK_PID);
  let calls = 0;
  const scene = await createLocalScene({
    callerLines: [initLine("init-rb")],
    uuid: "rb-1",
    start: (): PipeChild => {
      calls += 1;
      if (calls === 1) {
        throw new Error("boom: translator missing");
      }
      return rolledBack.child;
    },
  });
  const outcome = await scene.control.execute({
    id: "ctrl-rb",
    kind: "pipeSetModel",
    model: "claude-antigravity--gem-4-carbon",
  });
  expect(outcome).toMatchObject({
    ok: false,
    errorKind: "refused",
    reason: expect.stringContaining("could not be started"),
  });
  expect(scene.toDesktop.some((line) => line.includes("seatd-pipe-set-model-rb-1"))).toBe(false);
  await scene.finish(rolledBack);
});
