import { controlLine, createLineStream, findControlReply, type LineStream } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpSessionMapping, JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { FakeCodex } from "./_codex-fake-server.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps, CodexStartOptions } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * A Codex session whose Codex can be restarted, driven as Desktop drives it. Each start is a new fake app-server, and
 * they share one thread as real ones do: Codex refuses a thread to a process while another still has it (codex-cli
 * 0.170.0, "already has an active writer"), so a Codex opened before the last one has gone gets a new thread instead.
 */

const THREAD_ID = "thread-1";

/** A command Codex runs, by its step, and the thread that runs it. */
interface RunningCommand {
  readonly id: string;
  readonly command: string;
  readonly processId: string;
  readonly threadId: string;
}

interface StartedCodex {
  readonly codex: FakeCodex;
  /** The commands it runs, by their terminal. */
  readonly commands: Map<string, RunningCommand>;
  /** The names of the MCP servers it was started with. */
  readonly servers: readonly string[];
}

interface RestartWorld {
  readonly started: StartedCodex[];
  readonly emitted: JsonRecord[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  /** The folders there are; any other path names none. */
  readonly folders: Set<string>;
  /** Codex cannot be started while this is set, for the reason it gives. */
  failure: string | undefined;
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

function startFakeCodex(
  lock: Lock,
  at: number,
): Pick<StartedCodex, "codex" | "commands"> & { connection: FakeCodex["connection"] } {
  let turns = 0;
  const commands: StartedCodex["commands"] = new Map();
  const codex = createFakeCodex((method, params, self) => {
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
      // As Codex does, it ends only a command of the thread it is asked for.
      const command = commands.get(stringField(params, "processId") ?? "");
      const isIts = command !== undefined && command.threadId === stringField(params, "threadId");
      if (isIts) {
        commands.delete(command.processId);
        self.emit(commandNotice("item/completed", command, { status: "failed", exitCode: -1 }));
      }
      return { kind: "result", result: { terminated: isIts } };
    }
    return { kind: "result", result: {} };
  });
  // Codex goes some time after it is told to, and holds its thread until then.
  const exited = codex.connection.exited.then(async () => {
    await Bun.sleep(1);
    lock.holder = undefined;
  });
  return { codex, commands, connection: { ...codex.connection, exited } };
}

function notice(method: string, params: JsonRecord): JsonRecord {
  return { jsonrpc: "2.0", method, params };
}

function commandNotice(method: string, command: RunningCommand, end: JsonRecord): JsonRecord {
  const { threadId, ...step } = command;
  return notice(method, { threadId, item: { ...step, type: "commandExecution", ...end } });
}

function depsOf(world: Omit<RestartWorld, "running">, args: readonly string[]): CodexSessionDeps {
  let seq = 0;
  const lock: Lock = { holder: undefined };
  const mappings = new Map<string, AcpSessionMapping>();
  const transcript: string[] = [];
  return {
    cwd: "/work/first",
    home: "/home/person",
    prefix: CODEX_MODEL_PREFIX,
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol", "--session-id=desktop-restart", ...args]),
    now: () => Date.now(),
    uuid: (): string => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): unknown => world.emitted.push(line),
    log: (): void => undefined,
    realFolderOf: (path: string): string | undefined => [...world.folders].find((folder) => folder === path),
    startCodex: ({ mcpServers }: CodexStartOptions): ReturnType<CodexSessionDeps["startCodex"]> => {
      if (world.failure !== undefined) {
        return Promise.resolve({ connection: undefined, reason: world.failure });
      }
      const { codex, commands, connection } = startFakeCodex(lock, world.started.length + 1);
      world.started.push({ codex, commands, servers: mcpServers.map((server) => server.name) });
      return Promise.resolve({ connection, reason: "" });
    },
    startSdkBridge: () =>
      Promise.resolve({ urlPrefix: "http://127.0.0.1:1/mcp", token: "t", close: (): void => undefined }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(transcript.join("\n")),
      appendLine: (line: string): Promise<void> => {
        transcript.push(line.trimEnd());
        return Promise.resolve();
      },
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
    sessionMap: {
      read: (id: string) => Promise.resolve(mappings.get(id)),
      write: (id: string, mapping: AcpSessionMapping): Promise<void> => {
        mappings.set(id, mapping);
        return Promise.resolve();
      },
    },
  };
}

const EXTERNAL = { command: "/usr/bin/env", args: ["one"] };

/** A session that answered `initialize` with Desktop's own server `desk` and the external one `one`. */
async function openRestartWorld(args: readonly string[] = []): Promise<RestartWorld> {
  const parts = {
    started: [],
    emitted: [],
    stdin: createLineStream(),
    folders: new Set<string>(),
    failure: undefined,
  };
  const world: RestartWorld = { ...parts, running: Promise.resolve() };
  const running = runCodexSession(depsOf(world, args), world.stdin.iterable);
  const opened = Object.assign(world, { running });
  await ask(opened, { subtype: "initialize", sdkMcpServers: ["desk"], mcpServers: { one: EXTERNAL } });
  return opened;
}

let asked = 0;

/** Sends Desktop's request and returns what it was answered. */
async function ask(world: RestartWorld, request: JsonRecord): Promise<JsonRecord> {
  asked += 1;
  const id = `ask-${asked}`;
  world.stdin.push(controlLine(id, request));
  await waitUntil(
    () => findControlReply(world.emitted, id) !== undefined,
    `${JSON.stringify(request)} answered`,
  );
  return recordField(findControlReply(world.emitted, id), "response") ?? {};
}

/** Each connector's status, as Desktop is told it. */
async function connectors(world: RestartWorld): Promise<Record<string, unknown>> {
  const answer = recordField(await ask(world, { subtype: "mcp_status" }), "response");
  const rows = arrayField(answer, "mcpServers").filter(isJsonRecord);
  return Object.fromEntries(rows.map((row) => [row.name, row.status]));
}

function lastStarted(world: RestartWorld): StartedCodex {
  const last = world.started.at(-1);
  if (last === undefined) {
    throw new Error("no Codex was started");
  }
  return last;
}

function lastCodex(world: RestartWorld): FakeCodex {
  return lastStarted(world).codex;
}

function turnsOf(codex: FakeCodex): readonly JsonRecord[] {
  return codex.calls.filter((call) => call.method === "turn/start").map((call) => call.params);
}

function allTurns(world: RestartWorld): number {
  return world.started.flatMap(({ codex }) => turnsOf(codex)).length;
}

/** Sends a message and waits until Codex runs its turn. Returns that turn's `turn/start`. */
async function beginTurn(world: RestartWorld, text: string): Promise<JsonRecord> {
  const before = allTurns(world);
  world.stdin.push({ type: "user", uuid: `u-${text}`, message: { role: "user", content: text } });
  await waitUntil(() => allTurns(world) > before, `${text} given to Codex`);
  return turnsOf(lastCodex(world)).at(-1) ?? {};
}

function resultCount(world: RestartWorld): number {
  return world.emitted.filter((line) => line.type === "result").length;
}

async function endTurn(world: RestartWorld, codex = lastCodex(world)): Promise<void> {
  const before = resultCount(world);
  const id = `codex-${world.started.findIndex((one) => one.codex === codex) + 1}-turn-${turnsOf(codex).length}`;
  codex.emit(notice("turn/completed", { turn: { id, status: "completed" } }));
  await waitUntil(() => resultCount(world) > before, `${id} over`);
}

/** Runs a whole turn. */
async function runTurn(world: RestartWorld, text: string): Promise<JsonRecord> {
  const started = await beginTurn(world, text);
  await endTurn(world);
  return started;
}

async function closeWorld(world: RestartWorld): Promise<void> {
  world.stdin.end();
  await world.running;
}

export type { RestartWorld, RunningCommand };
export {
  ask,
  beginTurn,
  closeWorld,
  commandNotice,
  connectors,
  EXTERNAL,
  endTurn,
  lastCodex,
  lastStarted,
  notice,
  openRestartWorld,
  runTurn,
  THREAD_ID,
};
