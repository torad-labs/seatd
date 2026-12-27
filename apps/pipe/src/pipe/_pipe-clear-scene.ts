import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { LauncherIdentity } from "../acp/acp-launcher-identity.policy.ts";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { GROUP, inScene, PROGRAM, SCOPE, SEAT, SEAT_TOKEN, until, WRAPPER } from "./_pipe-scene.ts";
import type { StandIn } from "./_pipe-stand-in.ts";
import { wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";
import type { PipeRunDeps } from "./pipe-run.types.ts";
import type { PipeTimer } from "./pipe-timer.service.ts";

/*
 * A Desktop session on a translator, Gemini or GPT, where the person types a clear (docs/architecture.md section 2.1):
 * the plan with both translators, Desktop's launch and lines as it writes them, and how a test reads what the
 * programs were started with and what Desktop was told.
 */

const TRANSLATOR = "/usr/local/bin/seatd-pipe";
const OLD_ID = "cfb182dd-0000-4000-8000-0000000000a1";
const CLEAR_UUID = "0d1e2f30-0000-4000-8000-0000000000c1";
const GEMINI = "claude-antigravity--gem-4-neon";
const CODEX = "claude-oai--6.2-sol";
const FABLE = "claude-fable-5-2";
const INITIALIZE = '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}';
const SET_FABLE = `{"type":"control_request","request_id":"r-fable","request":{"subtype":"set_model","model":"${FABLE}"}}`;
const BRIEF = '{"type":"user","uuid":"brief-1","message":{"role":"user","content":"Run the brief"}}';
const PERMISSION_ASK =
  '{"type":"control_request","request_id":"ask-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{}}}';
const PERMISSION_ANSWER =
  '{"type":"control_response","response":{"subtype":"success","request_id":"ask-1","response":{}}}';
const FRESH_ID_ARG = /^--session-id=(?<id>.+)$/u;
const RESUMING_ARG = /^(?:--resume|--continue|--fork-session|-r$|-c$)/u;
const REQUEST_ID = /"request_id":"(?<id>[^"]+)"/u;

/** Desktop's line for a message the person typed, as it writes one; `more` holds fields such as a priority. */
function typed(content: string, more = "", uuid = CLEAR_UUID): string {
  const words = JSON.stringify(content);
  return `{"type":"user","uuid":"${uuid}","session_id":"","parent_tool_use_id":null,${more}"origin":{"kind":"human"},"message":{"role":"user","content":${words}}}`;
}

function initOf(sessionId: string, model: string): string {
  return `{"type":"system","subtype":"init","session_id":"${sessionId}","model":"${model}"}`;
}

function resultOf(sessionId: string): string {
  return `{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"${sessionId}"}`;
}

function translatorSwitch(prefix: string, mode: string): JsonValue {
  return { prefix, translator: TRANSLATOR, translatorArgs: [mode], standInFlag: "--stands-in-for" };
}

function planFor(args: readonly string[]): JsonValue {
  return {
    ok: true,
    result: {
      seat: SEAT,
      token: SEAT_TOKEN,
      argv: [...WRAPPER, PROGRAM, ...args],
      env: Object.fromEntries([
        ["SEATD_SEAT", SEAT],
        ["SEATD_SEAT_TOKEN", SEAT_TOKEN],
      ]),
      scope: SCOPE,
      modelSwitches: [
        translatorSwitch("claude-antigravity--", "--agy"),
        translatorSwitch("claude-oai--", "--codex"),
      ],
    },
  };
}

/** Desktop's launch of a session it resumes on `model`, as it launches one: resumed, and forked from it. */
function launchArgsOn(model: string): readonly string[] {
  return ["--input-format", "stream-json", `--model=${model}`, `--resume=${OLD_ID}`, "--fork-session"];
}

function inputOf(started: FakeProcess | undefined): string {
  return started?.read?.join("") ?? "";
}

/** The conversation a started program was given to begin fresh, from its `--session-id=` argument. */
function freshIdOf(started: FakeProcess | undefined): string | undefined {
  for (const arg of started?.argv ?? []) {
    const id = FRESH_ID_ARG.exec(arg)?.groups?.id;
    if (id !== undefined) {
      return id;
    }
  }
  return undefined;
}

/** The arguments that would have the program continue a conversation, which a fresh one has none of. */
function resumingArgsOf(started: FakeProcess | undefined): readonly string[] {
  return (started?.argv ?? []).filter((arg) => RESUMING_ARG.test(arg));
}

/** The replayed `initialize` a started translator was given, answered as a translator answers it after its init. */
function answerInitialize(started: FakeProcess | undefined): void {
  const [replayed] = inputOf(started).split("\n");
  const requestId = REQUEST_ID.exec(replayed ?? "")?.groups?.id ?? "";
  started?.say(
    `{"type":"control_response","response":{"subtype":"success","request_id":"${requestId}","response":{}}}`,
  );
}

/** The fake translator answers the in-order inquiry when the scenario has finished its last accepted action. */
async function answerDrain(started: FakeProcess | undefined, drained = true): Promise<void> {
  const inquiry = (): string | undefined =>
    inputOf(started)
      .split("\n")
      .find((line) => line.includes('"subtype":"seatd_drain_before_replace"'));
  await until(() => inquiry() !== undefined, "the translator received the drain inquiry");
  const requestId = REQUEST_ID.exec(inquiry() ?? "")?.groups?.id;
  started?.say(
    `{"type":"control_response","response":{"subtype":"success","request_id":"${requestId}","response":{"drained":${drained}}}}`,
  );
}

/** What Desktop was told from the clear on: the reset, the new conversation's init, the echo and the result. */
function clearFramesOf(seen: readonly string[]): readonly unknown[] {
  const at = seen.findIndex((line) => line.includes('"conversation_reset"'));
  if (at === -1) {
    return [];
  }
  return seen.slice(at).map((line): unknown => JSON.parse(line));
}

/** A running session: the launcher, its host and Desktop, the session started on `args`, its first program up. */
interface ClearSession {
  readonly daemon: StandIn;
  readonly diagnostics: readonly string[];
  readonly host: Host;
  readonly running: Promise<number>;
  readonly first: FakeProcess | undefined;
  seen(): readonly string[];
}

interface SessionOptions {
  readonly firstLines?: readonly string[];
  readonly hasSeatdLines?: boolean;
  readonly hasPipeControl?: boolean;
  beforeRecordRead?(): Promise<void>;
  beforeOutput?(bytes: Uint8Array): Promise<void> | undefined;
  onStart?(started: FakeProcess, index: number): void;
  sleep?(ms: number, scene: (ms: number) => Promise<void>): Promise<void>;
  /** The clock its control commands and seatd's routes are waited for by. */
  readonly timer?: PipeTimer;
  /** Which process the launcher is, as its host answers it; a launcher with none tells its translators nothing. */
  readonly launcher?: LauncherIdentity;
  onSignal?(forward: (signal: string) => void): void;
}

/** The launcher's own dependencies with what the test puts between it and the world. */
function launchedWith(deps: PipeRunDeps, options: SessionOptions = {}): PipeRunDeps {
  let launched = deps;
  const output = launched.desktop;
  const { beforeOutput } = options;
  if (output !== undefined && beforeOutput !== undefined) {
    launched = {
      ...launched,
      desktop: {
        ...output,
        write: async (bytes: Uint8Array): Promise<void> => {
          await beforeOutput(bytes);
          await output.write(bytes);
        },
      },
    };
  }
  const read = options.beforeRecordRead;
  if (read !== undefined) {
    launched = {
      ...launched,
      sessionIdOfPid: async (pid: number): Promise<string | undefined> => {
        await read();
        return deps.sessionIdOfPid(pid);
      },
    };
  }
  const { sleep, launcher, onSignal, timer } = options;
  if (timer !== undefined) {
    launched = { ...launched, timer };
  }
  if (launcher !== undefined) {
    launched = { ...launched, launcher };
  }
  if (onSignal !== undefined) {
    launched = {
      ...launched,
      onSignal: (forward: (signal: string) => void): (() => void) => {
        onSignal(forward);
        return (): void => undefined;
      },
    };
  }
  if (sleep !== undefined) {
    launched = { ...launched, sleep: (ms: number): Promise<void> => sleep(ms, deps.sleep) };
  }
  return launched;
}

/**
 * Runs `body` on a session Desktop launched with `args`, after Desktop's `initialize` and then `firstLines`; with
 * `hasSeatdLines`, the daemon is one that hands seatd's own lines over, each when the test offers it, and with
 * `hasPipeControl` its control commands too; with `sleep`, the launcher's waits go through it, given the scene's own;
 * with `onSignal`, the test is handed what delivers a signal to the launcher.
 */
async function onSession(
  args: readonly string[],
  body: (session: ClearSession) => Promise<void>,
  options?: SessionOptions,
): Promise<void> {
  const script = {
    pipeSpawn: planFor(args),
    ...(options?.hasSeatdLines === true && { pipeInput: [] }),
    ...(options?.hasPipeControl === true && { hasPipeControl: true }),
  };
  await inScene(script, async ({ daemon, host, deps, lines }) => {
    wireHost(host);
    if (options?.onStart !== undefined) {
      host.onStart(options.onStart);
    }
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send([INITIALIZE, ...(options?.firstLines ?? [])].map((line) => `${line}\n`).join(""));
    const running = runPipe(
      ["--root", daemon.root, "--name", SEAT, "--group", GROUP, "--", PROGRAM, ...args],
      launchedWith(desktop.deps, options),
    );
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;
    await body({ daemon, host, running, first, diagnostics: lines, seen: desktop.seen });
  });
}

export {
  answerDrain,
  answerInitialize,
  BRIEF,
  CLEAR_UUID,
  CODEX,
  clearFramesOf,
  FABLE,
  freshIdOf,
  GEMINI,
  INITIALIZE,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  PERMISSION_ANSWER,
  PERMISSION_ASK,
  resultOf,
  resumingArgsOf,
  SET_FABLE,
  typed,
};
