import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { type FakeSpawnedChild, makeFakeChild } from "./_pipe-fake-child.ts";
import { until } from "./_pipe-scene.ts";
import { createPipeControl, type PipeControlRunner } from "./pipe-control.service.ts";
import { createModelSwitchController } from "./pipe-model-switch.service.ts";
import type { ChildStartedOptions, SwitchWork } from "./pipe-model-switch-swap.types.ts";
import { createOpenTurnWatch, type OpenTurnWatch } from "./pipe-open-turn.service.ts";
import { createRelay } from "./pipe-relay.service.ts";
import type { ModelSwitchController, ModelSwitchDeps, PipeChild, Registration } from "./pipe-run.types.ts";
import { createStdoutRelay, type StdoutRelay } from "./pipe-stdout-relay.service.ts";
import type { PipeTimer } from "./pipe-timer.service.ts";

/*
 * A Desktop pipe seat for `pipeSetModel`'s tests: the real relays, open-turn watch and model-switch controller over
 * fake programs whose input the test reads and whose output it writes, with Desktop's side kept as lines.
 */

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const FIRST_PID = 101;
const SECOND_PID = 202;
const ROLLBACK_PID = 303;
const PIPE_TIMEOUT_MS = 5000;
const SHORT_PIPE_TIMEOUT_MS = 100;
const SET_MODEL_ID_PREFIX = "seatd-pipe-set-model-";
const SAME_HARNESS_MODEL = "claude-sonnet-4-6";
const OTHER_HARNESS_MODEL = "claude-antigravity--gem-4-carbon";
const MARKER_LINE = JSON.stringify({ type: "system", subtype: "marker" });

/** Desktop's side of the program's input: its lines, then whatever it says later, until it closes. */
function openCallerStream(lines: readonly string[]): {
  readonly stream: AsyncIterable<Uint8Array>;
  say(text: string): void;
  close(): void;
} {
  let caller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller: ReadableStreamDefaultController<Uint8Array>): void {
      caller = controller;
      for (const line of lines) {
        controller.enqueue(ENCODER.encode(`${line}\n`));
      }
    },
  });
  return {
    stream,
    say: (text: string): void => caller?.enqueue(ENCODER.encode(text)),
    close: (): void => caller?.close(),
  };
}

function initLine(requestId: string): string {
  return JSON.stringify({
    type: "control_request",
    ...pipeBindings.process.desktop.startSession.wireObject([["request_id", requestId]]),
    request: { subtype: "initialize" },
  });
}

const USER_LINE = JSON.stringify({ type: "user", message: { role: "user", content: "hi" } });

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
    modelSwitch: { prefix: "claude-antigravity--", translator: "agy", standInFlag: "--agy" },
    modelSwitches: [{ prefix: "claude-antigravity--", translator: "agy", standInFlag: "--agy" }],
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
  /** Desktop says more on the program's input: part of a line holds back what the launcher puts in. */
  callerSays(text: string): void;
  finish(activeChild: FakeSpawnedChild): Promise<void>;
}

function hasLineWith(lines: readonly string[], text: string): boolean {
  return lines.some((line) => line.includes(text));
}

/** The uuids a scene hands out, one per synthetic request, in order. */
function uuidsOf(...ids: readonly string[]): () => string {
  const left = [...ids];
  return (): string => left.shift() ?? "spent";
}

/** The real model-switch controller over the seat's first program, its swaps allowed. */
function localController(parts: {
  start(argv: readonly string[]): PipeChild;
  readonly first: FakeSpawnedChild;
  readonly openTurn: OpenTurnWatch;
  readonly stdout: StdoutRelay;
  readonly work: SwitchWork | undefined;
}): ModelSwitchController {
  const { plan, registration } = makeLocalRegistration();
  const controller = createModelSwitchController({
    deps: makeLocalDeps(parts.start),
    plan,
    executable: "/usr/bin/claude",
    args: ["--resume", "sess-1"],
    registration,
    firstChild: parts.first.child,
    firstChildArgv: ["/usr/bin/claude", "--resume", "sess-1"],
    isStdoutRelayed: true,
    onChildStarted: (child: PipeChild, startedOptions?: ChildStartedOptions): void =>
      parts.openTurn.attach(child, startedOptions),
    openTurn: parts.openTurn,
    stdoutRelay: parts.stdout,
    work: parts.work,
  });
  controller.allowSwaps();
  return controller;
}

async function createLocalScene(options: {
  readonly callerLines: readonly string[];
  uuid(): string;
  start(argv: readonly string[]): PipeChild;
  readonly first?: FakeSpawnedChild;
  readonly pipeTimeoutMs?: number;
  readonly timer?: PipeTimer;
  /** What the program runs beside its turns; nothing unless given. */
  readonly work?: SwitchWork;
}): Promise<LocalPipeScene> {
  const first = options.first ?? makeFakeChild(FIRST_PID);
  const toDesktop: string[] = [];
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
  const controller = localController({
    start: options.start,
    first,
    openTurn,
    stdout,
    work: options.work,
  });
  const relay = createRelay(first.input, controller.relayOptions);
  const caller = openCallerStream(options.callerLines);
  const pumpDone = relay.pump(caller.stream);
  await until(
    () => first.stdinLines.length >= options.callerLines.length,
    "the caller's lines reached the program",
  );
  const control = createPipeControl({
    relay,
    stdout,
    openTurn,
    pipeTimeoutMs: options.pipeTimeoutMs ?? PIPE_TIMEOUT_MS,
    timer: options.timer,
    uuid: options.uuid,
    heldChange: controller.heldChange,
  });
  return {
    first,
    toDesktop,
    openTurn,
    control,
    callerSays: caller.say,
    finish: async (activeChild: FakeSpawnedChild): Promise<void> => {
      caller.close();
      activeChild.exit(0);
      await pumpDone;
    },
  };
}

function refuseSwap(): PipeChild {
  throw new Error("should not swap for a same-harness model");
}

export {
  createLocalScene,
  FIRST_PID,
  hasLineWith,
  initLine,
  MARKER_LINE,
  OTHER_HARNESS_MODEL,
  okResponseLine,
  ROLLBACK_PID,
  refuseSwap,
  SAME_HARNESS_MODEL,
  SECOND_PID,
  SET_MODEL_ID_PREFIX,
  SHORT_PIPE_TIMEOUT_MS,
  USER_LINE,
  uuidsOf,
};
