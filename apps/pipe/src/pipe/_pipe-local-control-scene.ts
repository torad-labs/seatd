import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { outputOf } from "./_pipe-desktop.ts";
import { until } from "./_pipe-scene.ts";
import { createPipeControl, type PipeControlRunner } from "./pipe-control.service.ts";
import { createModelSwitchController } from "./pipe-model-switch.service.ts";
import type { ChildStartedOptions } from "./pipe-model-switch-swap.service.ts";
import { createOpenTurnWatch, type OpenTurnWatch } from "./pipe-open-turn.service.ts";
import { createRelay, type RelaySink } from "./pipe-relay.service.ts";
import type { ChildExit, ModelSwitchDeps, PipeChild, Registration } from "./pipe-run.types.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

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
/** Long enough that a wait bounded by the whole of it, not half, is told apart on a loaded machine. */
const HALVED_PIPE_TIMEOUT_MS = 600;
const SET_MODEL_ID_PREFIX = "seatd-pipe-set-model-";
const SAME_HARNESS_MODEL = "claude-sonnet-4-6";
const OTHER_HARNESS_MODEL = "claude-antigravity--gem-4-carbon";
const MARKER_LINE = JSON.stringify({ type: "system", subtype: "marker" });

interface FakeSpawnedChild {
  readonly child: PipeChild;
  readonly input: RelaySink;
  readonly stdinLines: string[];
  say(line: string): void;
  exit(code?: number): void;
}

/** A program's input and output; a write of a line holding `failOn` fails, as a write to a closed pipe does. */
function makeFakeChild(pid: number, failOn?: string): FakeSpawnedChild {
  const stdinLines: string[] = [];
  const exited = Promise.withResolvers<ChildExit>();
  const out = outputOf(true);
  const input: RelaySink = {
    write: (bytes: Uint8Array): void => {
      const text = DECODER.decode(bytes);
      if (failOn !== undefined && text.includes(failOn)) {
        throw new Error("EPIPE: the program closed its input");
      }
      for (const line of text.split("\n")) {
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

function hasLineWith(lines: readonly string[], text: string): boolean {
  return lines.some((line) => line.includes(text));
}

/** The uuids a scene hands out, one per synthetic request, in order. */
function uuidsOf(...ids: readonly string[]): () => string {
  const left = [...ids];
  return (): string => left.shift() ?? "spent";
}

async function createLocalScene(options: {
  readonly callerLines: readonly string[];
  uuid(): string;
  start(argv: readonly string[]): PipeChild;
  readonly first?: FakeSpawnedChild;
  readonly pipeTimeoutMs?: number;
}): Promise<LocalPipeScene> {
  const first = options.first ?? makeFakeChild(FIRST_PID);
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
  await until(
    () => first.stdinLines.length >= options.callerLines.length,
    "the caller's lines reached the program",
  );
  const control = createPipeControl({
    relay,
    stdout,
    openTurn,
    pipeTimeoutMs: options.pipeTimeoutMs ?? PIPE_TIMEOUT_MS,
    uuid: options.uuid,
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

function refuseSwap(): PipeChild {
  throw new Error("should not swap for a same-harness model");
}

export {
  createLocalScene,
  FIRST_PID,
  HALVED_PIPE_TIMEOUT_MS,
  hasLineWith,
  initLine,
  MARKER_LINE,
  makeFakeChild,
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
