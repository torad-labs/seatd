import { controlLine, createLineStream, findControlReply, type LineStream } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpSessionMapping, JsonRecord, SdkBridgeOptions } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { arrayField, isJsonRecord, recordField } from "../acp/acp-json.policy.ts";
import type { FakeCodex } from "./_codex-fake-server.ts";
import {
  type Lock,
  notice,
  type RestartFakes,
  type StartedCodex,
  startFakeCodex,
} from "./_codex-restart-fake.ts";
import type { Gate } from "./_codex-send-now-world.ts";
import type { CodexSessionDeps, CodexStartOptions } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * A Codex session whose Codex can be restarted (`_codex-restart-fake.ts`), driven as Desktop drives it.
 */

interface RestartWorld extends RestartFakes {
  readonly emitted: JsonRecord[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  /** The folders there are; any other path names none. */
  readonly folders: Set<string>;
  /** Where the session's files were moved, each time; none can be while `unmovable` says why. */
  readonly filesMovedTo: string[];
  unmovable: string | undefined;
  /** The lines of the session's transcript. */
  readonly transcript: string[];
  /** What the session map was told a thread holds, each time it was written. */
  readonly mapped: AcpSessionMapping[];
  /** Codex cannot be started while this is set, for the reason it gives. */
  failure: string | undefined;
  /** A Codex being started waits here. */
  opening: Gate | undefined;
  /** A line being written to the transcript waits here. */
  writing: Gate | undefined;
  /** Codex calling one of Desktop's own servers over the bridge the session opened for it. */
  forward: SdkBridgeOptions["forward"] | undefined;
}

function depsOf(world: Omit<RestartWorld, "running">, args: readonly string[]): CodexSessionDeps {
  let seq = 0;
  const lock: Lock = { holder: undefined };
  const mappings = new Map<string, AcpSessionMapping>();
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
    saveAttached: (): string => "/attached/file",
    moveSession: (_sessionId: string, folder: string): void => {
      if (world.unmovable !== undefined) {
        throw new Error(world.unmovable);
      }
      world.filesMovedTo.push(folder);
    },
    startCodex: async ({ mcpServers }: CodexStartOptions): ReturnType<CodexSessionDeps["startCodex"]> => {
      if (world.failure !== undefined) {
        return { connection: undefined, reason: world.failure };
      }
      const { codex, commands, connection } = startFakeCodex(lock, world);
      world.started.push({ codex, commands, servers: mcpServers.map((server) => server.name) });
      await world.opening?.wait();
      return { connection, reason: "" };
    },
    startSdkBridge: ({ forward }: SdkBridgeOptions): ReturnType<CodexSessionDeps["startSdkBridge"]> => {
      world.forward = forward;
      return Promise.resolve({
        urlPrefix: "http://127.0.0.1:1/mcp",
        token: "t",
        close: (): void => undefined,
      });
    },
    openTranscript: () => ({
      readExisting: () => Promise.resolve(world.transcript.join("\n")),
      appendLine: async (line: string): Promise<void> => {
        await world.writing?.wait();
        world.transcript.push(line.trimEnd());
      },
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
    sessionMap: {
      read: (id: string) => Promise.resolve(mappings.get(id)),
      write: (id: string, mapping: AcpSessionMapping): Promise<void> => {
        mappings.set(id, mapping);
        world.mapped.push(mapping);
        return Promise.resolve();
      },
    },
  };
}

const EXTERNAL = { command: "/usr/bin/env", args: ["one"] };

/** A session that answered `initialize` with Desktop's own server `desk` and the external one `one`. */
async function openRestartWorld(args: readonly string[] = []): Promise<RestartWorld> {
  const world: RestartWorld = {
    started: [],
    emitted: [],
    stdin: createLineStream(),
    folders: new Set<string>(),
    filesMovedTo: [],
    unmovable: undefined,
    transcript: [],
    mapped: [],
    failure: undefined,
    opening: undefined,
    writing: undefined,
    forward: undefined,
    ending: undefined,
    interrupting: undefined,
    isStopRefused: false,
    terminalEnd: "ended",
    next: undefined,
    running: Promise.resolve(),
  };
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

export type { RestartWorld };
export {
  ask,
  beginTurn,
  closeWorld,
  connectors,
  EXTERNAL,
  endTurn,
  lastCodex,
  lastStarted,
  openRestartWorld,
  runTurn,
};
