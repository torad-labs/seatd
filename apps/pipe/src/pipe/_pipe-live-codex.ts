import { createLineStream } from "../acp/_acp-fake.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import type { CodexSessionDeps } from "../codex/codex.types.ts";
import { CODEX_MODEL_PREFIX } from "../codex/codex-protocol.policy.ts";
import { runCodexSession } from "../codex/codex-session.service.ts";
import { inputOf, OLD_ID, type onSession } from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";

type Scene = Parameters<Parameters<typeof onSession>[1]>[0];
interface CodexEdges {
  start: CodexSessionDeps["startCodex"];
  idle?(): Promise<void>;
}

interface Translator {
  /** Feed just the complete lines that the launcher has actually written since the previous feed. */
  feed(): void;
  readonly saved: readonly string[];
  stop(): Promise<void>;
}

function depsOf(scene: Scene, edges: CodexEdges, shutdown: AbortSignal, saved: string[]): CodexSessionDeps {
  let sequence = 0;
  return {
    cwd: "/fixture",
    prefix: CODEX_MODEL_PREFIX,
    realFolderOf: (path: string): string => path,
    saveAttached: (): string => "/attached/file",
    moveSession: (): void => undefined,
    launch: parseClaudeArgs([`--session-id=${OLD_ID}`]),
    shutdown,
    now: () => 0,
    uuid: (): string => {
      sequence += 1;
      return `translator-${sequence}`;
    },
    log: (): void => undefined,
    writeLine: (frame: JsonRecord): void => {
      if (!shutdown.aborted) {
        scene.first?.say(JSON.stringify(frame));
      }
    },
    startCodex: edges.start,
    startSdkBridge: () => Promise.reject(new Error("no SDK servers requested")),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(undefined),
      appendLine: (line: string): Promise<void> => {
        saved.push(line);
        return Promise.resolve();
      },
    }),
    openSessionRecord: () => ({
      write: (row: { readonly isBusy: boolean }): Promise<void> => {
        if (!row.isBusy && edges.idle !== undefined) {
          return edges.idle();
        }
        return Promise.resolve();
      },
      remove: () => Promise.resolve(),
    }),
  };
}

/** Feeds `stdin` just the complete lines written to `process` since the previous feed. */
function childInput(
  process: FakeProcess | undefined,
  stdin: ReturnType<typeof createLineStream>,
): { feed(): void } {
  let fed = 0;
  return {
    feed: (): void => {
      const lines = inputOf(process).split("\n").slice(0, -1);
      for (const line of lines.slice(fed)) {
        const record = parseJsonRecordLine(line);
        if (record !== undefined) {
          stdin.push(record);
        }
      }
      fed = lines.length;
    },
  };
}

/** Connect the production translator to the original child's input/output. Signals really stop this instance. */
function attachCodex(scene: Scene, edges: CodexEdges): Translator {
  const stdin = createLineStream();
  const saved: string[] = [];
  const shutdown = new AbortController();
  const session = runCodexSession(depsOf(scene, edges, shutdown.signal, saved), stdin.iterable);
  scene.host.onSignal((child: FakeProcess, signal: string): void => {
    if (child === scene.first) {
      shutdown.abort();
      stdin.end();
    }
    child.end({ code: undefined, signal });
  });
  return {
    saved,
    ...childInput(scene.first, stdin),
    stop: async (): Promise<void> => {
      shutdown.abort();
      stdin.end();
      await session;
      scene.host.started.at(-1)?.end({ code: 0, signal: undefined });
      await scene.running;
    },
  };
}

export { attachCodex, childInput };
