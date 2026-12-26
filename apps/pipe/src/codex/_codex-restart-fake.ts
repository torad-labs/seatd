import type { JsonRecord } from "../acp/acp.types.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import { createFakeCodex, type FakeCodex } from "./_codex-fake-server.ts";
import type { Gate } from "./_codex-send-now-world.ts";
import type { CodexConnection } from "./codex.types.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";
import type { TerminalEnd } from "./codex-running.types.ts";

/*
 * The app-servers of a Codex session that is restarted. Each start is a new fake one, and they share one thread as real
 * ones do: Codex refuses a thread to a process while another still has it (codex-cli 0.170.0, "already has an active
 * writer"), so a Codex opened before the last one has gone gets a new thread instead. Each runs commands, which it ends
 * as a test says.
 */

const THREAD_ID = "thread-1";

/** A command Codex runs, by its step, and the thread and turn that run it. */
interface RunningCommand {
  readonly id: string;
  readonly command: string;
  readonly processId: string;
  readonly threadId: string;
  readonly turnId: string;
}

interface StartedCodex {
  readonly codex: FakeCodex;
  /** The commands it runs, by their terminal. */
  readonly commands: Map<string, RunningCommand>;
  /** The names of the MCP servers it was started with. */
  readonly servers: readonly string[];
}

/** The Codexes started so far, and how they end a command. */
interface RestartFakes {
  readonly started: StartedCodex[];
  /** A command being ended waits here. */
  ending: Gate | undefined;
  /** A subagent's turn being stopped waits here. */
  interrupting: Gate | undefined;
  /** Codex refuses to stop a turn, and goes on with it. */
  isStopRefused: boolean;
  /**
   * What becomes of a command Codex is asked to end: it ends, it had just ended by itself, it outlives that, or Codex
   * goes before it answers.
   */
  terminalEnd: "ended" | "refused" | "running" | "lost";
  /** What a command's thread runs next, as soon as the command was ended, while no turn of it was stopped. */
  next: ((ended: RunningCommand) => RunningCommand | undefined) | undefined;
}

interface Lock {
  holder: FakeCodex | undefined;
}

function answerThread(lock: Lock, codex: FakeCodex, isResume: boolean): ReturnType<typeof threadNamed> {
  if (isResume && lock.holder !== undefined) {
    return { kind: "refused", code: -32_600, message: `thread ${THREAD_ID} already has an active writer` };
  }
  if (lock.holder !== undefined) {
    return threadNamed("thread-of-its-own");
  }
  lock.holder = codex;
  return threadNamed(THREAD_ID);
}

function threadNamed(
  id: string,
):
  | { readonly kind: "result"; readonly result: JsonRecord }
  | { readonly kind: "refused"; readonly code: number; readonly message: string } {
  return { kind: "result", result: { thread: { id } } };
}

function runCommand(started: Pick<StartedCodex, "codex" | "commands">, command: RunningCommand): void {
  started.commands.set(command.processId, command);
  started.codex.emit(commandNotice("item/started", command, { status: "inProgress" }));
}

/** Answers `terminate` as Codex does: it ends only a command of the thread it is asked for. */
function terminate(
  world: RestartFakes,
  fake: Pick<StartedCodex, "codex" | "commands"> & { readonly stopped: ReadonlySet<unknown> },
  params: JsonRecord,
): boolean {
  const command = fake.commands.get(stringField(params, "processId") ?? "");
  if (command === undefined || command.threadId !== params.threadId) {
    return false;
  }
  fake.commands.delete(command.processId);
  if (world.terminalEnd === "refused") {
    fake.codex.emit(commandNotice("item/completed", command, { status: "completed", exitCode: 0 }));
    return false;
  }
  fake.codex.emit(commandNotice("item/completed", command, { status: "failed", exitCode: -1 }));
  const next = world.next?.(command);
  if (next !== undefined && !fake.stopped.has(next.threadId)) {
    runCommand(fake, next);
  }
  return true;
}

function answerTerminate(
  world: RestartFakes,
  fake: Parameters<typeof terminate>[1],
  params: JsonRecord,
): CodexAnswer {
  if (world.terminalEnd === "lost") {
    fake.codex.closeIncoming();
    return { kind: "ended" };
  }
  return { kind: "result", result: { terminated: terminate(world, fake, params) } };
}

async function answerInterrupt(
  world: RestartFakes,
  { codex, stopped }: { readonly codex: FakeCodex; readonly stopped: Set<unknown> },
  { threadId = "", turnId = "" }: JsonRecord,
): Promise<CodexAnswer> {
  await world.interrupting?.wait();
  if (world.isStopRefused) {
    return { kind: "refused", code: -32_600, message: "no active turn to interrupt" };
  }
  stopped.add(threadId);
  codex.emit(notice("turn/completed", { threadId, turn: { id: turnId, status: "interrupted" } }));
  return { kind: "result", result: {} };
}

function startFakeCodex(
  lock: Lock,
  world: RestartFakes,
): Pick<StartedCodex, "codex" | "commands"> & { connection: CodexConnection } {
  const at = world.started.length + 1;
  let turns = 0;
  const commands: StartedCodex["commands"] = new Map();
  const stopped = new Set<unknown>();
  const codex = createFakeCodex(async (method, params, self) => {
    if (method === "thread/start" || method === "thread/resume") {
      return answerThread(lock, self, method === "thread/resume");
    }
    if (method === "turn/start") {
      turns += 1;
      return { kind: "result", result: { turn: { id: `codex-${at}-turn-${turns}` } } };
    }
    if (method === "config/read") {
      return { kind: "result", result: { config: {} } };
    }
    if (method === "thread/backgroundTerminals/terminate") {
      return answerTerminate(world, { codex: self, commands, stopped }, params);
    }
    if (method === "turn/interrupt") {
      return await answerInterrupt(world, { codex: self, stopped }, params);
    }
    return { kind: "result", result: {} };
  });
  // Codex goes some time after it is told to, and holds its thread until then.
  const exited = codex.connection.exited.then(async () => {
    await Bun.sleep(1);
    lock.holder = undefined;
  });
  const endTerminal = async (endByCodex: () => Promise<boolean | undefined>): Promise<TerminalEnd> => {
    await world.ending?.wait();
    const isEnded = await endByCodex();
    if (isEnded === false) {
      return "refused";
    }
    if (isEnded === undefined || world.terminalEnd === "lost") {
      return "unseen";
    }
    // Codex's word on the command is read before its processes are seen gone.
    await Bun.sleep(1);
    return world.terminalEnd;
  };
  return { codex, commands, connection: { ...codex.connection, exited, endTerminal } };
}

function notice(method: string, params: JsonRecord): JsonRecord {
  return { jsonrpc: "2.0", method, params };
}

function commandNotice(method: string, command: RunningCommand, end: JsonRecord): JsonRecord {
  const { threadId, turnId, ...step } = command;
  return notice(method, { threadId, turnId, item: { ...step, type: "commandExecution", ...end } });
}

export type { Lock, RestartFakes, RunningCommand, StartedCodex };
export { commandNotice, notice, runCommand, startFakeCodex, THREAD_ID };
