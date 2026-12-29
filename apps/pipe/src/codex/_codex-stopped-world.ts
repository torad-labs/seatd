import { controlLine, createLineStream, type LineStream } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpSessionMapping, JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { isJsonRecord, stringField } from "../acp/acp-json.policy.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Codex sessions over stores that outlive them, so a test can follow a message the person stopped across a Codex that
 * dies and a process that resumes the conversation. The Claude transcript and the session map are kept in memory and
 * shared by every session a test opens; each Codex app-server is a fake whose turns run until the test ends them or
 * the Codex dies, and which keeps what each of its turns was given.
 */

const SESSION_ID = "desktop-stopped";
const THREAD_ID = "thread-1";

/** A conversation another model ran, which Codex is owed as a handoff before the person's first message. */
const EARLIER_CONVERSATION: readonly string[] = [
  JSON.stringify({ type: "user", uuid: "t-1", message: { role: "user", content: "Prior prompt" } }),
  JSON.stringify({
    type: "assistant",
    uuid: "t-2",
    message: { role: "assistant", content: [{ type: "text", text: "Prior reply" }] },
  }),
];

interface Stores {
  readonly transcript: string[];
  readonly mappings: Map<string, AcpSessionMapping>;
}

/** A Codex app-server; `given` is the text of each turn it was given, its blocks joined by ` | `. */
interface StoppedCodex {
  readonly server: FakeRpc;
  beforeBusy?: { reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };
  readonly given: string[];
  endTurn(turn: number): void;
  die(): void;
}

interface Session {
  readonly emitted: JsonRecord[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
}

function storesHolding(transcript: readonly string[]): Stores {
  return { transcript: [...transcript], mappings: new Map() };
}

function textOf(input: unknown): string {
  if (!Array.isArray(input)) {
    return "";
  }
  return input
    .filter(isJsonRecord)
    .map((block) => stringField(block, "text") ?? "")
    .join(" | ");
}

function stoppedCodex(name: string): StoppedCodex {
  const given: string[] = [];
  const server = createFakeCodex((method, params) => {
    if (method === "thread/start" || method === "thread/resume") {
      return { kind: "result", result: { thread: { id: THREAD_ID } } };
    }
    if (method === "turn/start") {
      given.push(textOf(params.input));
      return { kind: "result", result: { turn: { id: `${name}-turn-${given.length}` } } };
    }
    return { kind: "result", result: {} };
  });
  return {
    server,
    given,
    endTurn: (turn: number): void => {
      server.emit({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: THREAD_ID, turn: { id: `${name}-turn-${turn}`, status: "completed" } },
      });
    },
    die: server.closeIncoming,
  };
}

function sessionDeps(
  stores: Stores,
  codexes: readonly StoppedCodex[],
  emitted: JsonRecord[],
): CodexSessionDeps {
  let seq = 0;
  let starts = 0;
  return {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    realFolderOf: (path: string): string => path,
    saveAttached: (): string => "/attached/file",
    moveSession: (): void => undefined,
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol", `--resume=${SESSION_ID}`]),
    now: () => Date.now(),
    uuid: (): string => {
      seq += 1;
      return `c-${emitted.length}-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (): void => undefined,
    startCodex: (): ReturnType<CodexSessionDeps["startCodex"]> => {
      const next = codexes[starts];
      starts += 1;
      return Promise.resolve({ connection: next?.server.connection, reason: "no more Codex in this test" });
    },
    startSdkBridge: () =>
      Promise.resolve({ urlPrefix: "http://127.0.0.1:1/mcp", token: "t", close: (): void => undefined }),
    openTranscript: () => ({
      readExisting: (): Promise<string | undefined> => {
        if (stores.transcript.length === 0) {
          return Promise.resolve(undefined);
        }
        return Promise.resolve(stores.transcript.map((line) => line.trimEnd()).join("\n"));
      },
      appendLine: (line: string): Promise<void> => {
        stores.transcript.push(line);
        return Promise.resolve();
      },
    }),
    openSessionRecord: () => ({
      write: ({ isBusy }: { readonly isBusy: boolean }): Promise<void> => {
        const held = codexes[starts - 1]?.beforeBusy;
        if (isBusy && held !== undefined) {
          held.reached.resolve();
          return held.release.promise;
        }
        return Promise.resolve();
      },
      remove: () => Promise.resolve(),
    }),
    sessionMap: {
      read: (id: string) => Promise.resolve(stores.mappings.get(id)),
      write: (id: string, mapping: AcpSessionMapping): Promise<void> => {
        stores.mappings.set(id, mapping);
        return Promise.resolve();
      },
    },
  };
}

/** A session of the conversation over `stores`, started and answered `initialize`, with `codexes` to start in order. */
async function openSession(stores: Stores, codexes: readonly StoppedCodex[]): Promise<Session> {
  const emitted: JsonRecord[] = [];
  const stdin = createLineStream();
  const running = runCodexSession(sessionDeps(stores, codexes, emitted), stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => emitted.some((line) => line.type === "control_response"), "initialize answered");
  return { emitted, stdin, running };
}

function userLine(uuid: string, marks: JsonRecord = {}): JsonRecord {
  return { type: "user", uuid, ...marks, message: { role: "user", content: `message ${uuid}` } };
}

function resultsOf(session: Session): readonly JsonRecord[] {
  return session.emitted.filter((line) => line.type === "result");
}

/** Hold the first busy write so Stop wins before the combined turn is sent; `marks` are those of `u-1`'s line. */
async function stopBeforeStart(session: Session, codex: StoppedCodex, marks: JsonRecord = {}): Promise<void> {
  const held = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  codex.beforeBusy = held;
  session.stdin.push(userLine("u-1", marks));
  await held.reached.promise;
  session.stdin.push(controlLine("stop", { subtype: "interrupt" }));
  await waitUntil(() => resultsOf(session).length === 1, "u-1 answered");
  held.release.resolve();
}

/** Whether the transcript has recorded the person's stopped message `u-1`. */
function hasRecordedStop(stores: Stores): boolean {
  return stores.transcript.some((line) => line.includes("message u-1"));
}

/** How many times every Codex together was given `text`. */
function timesGiven(codexes: readonly StoppedCodex[], text: string): number {
  return codexes.flatMap((codex) => codex.given).filter((given) => given.includes(text)).length;
}

function stopReasonsOf(session: Session): readonly (string | undefined)[] {
  return resultsOf(session).map((frame) => stringField(frame, "stop_reason"));
}

export type { Session, StoppedCodex, Stores };
export {
  EARLIER_CONVERSATION,
  hasRecordedStop,
  openSession,
  resultsOf,
  stopBeforeStart,
  stoppedCodex,
  stopReasonsOf,
  storesHolding,
  timesGiven,
  userLine,
};
