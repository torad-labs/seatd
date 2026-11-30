import { signalNumbersOf } from "@seatd/host/signal-numbers";
import type { AcpConnection, JsonRecord, SessionRecordStore } from "../acp/acp.types.ts";
import { createTranslatorAgyState } from "../acp/acp-agy-state.adapter.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { parseCodexBridgeConfig } from "../acp/acp-bridge-config.policy.ts";
import {
  claudeSessionRecordPathOf,
  createSessionMapStore,
  linesOfBytes,
  translatorFilesOf,
} from "../acp/acp-files.adapter.ts";
import { fetchGatewayModelIds } from "../acp/acp-gateway-models.adapter.ts";
import { startSdkMcpBridge } from "../acp/acp-mcp-bridge.adapter.ts";
import { createSessionRecordStore } from "../acp/acp-session-record.adapter.ts";
import { resolveFallbackClaudeVersion } from "../acp/acp-version.adapter.ts";
import { stripChildCredentials } from "../child-credentials.policy.ts";
import type { CodexSessionDeps, CodexStartOptions } from "./codex.types.ts";
import { createCodexChannel, describeError, isClosedPipeError } from "./codex-channel.adapter.ts";
import { codexMcpLaunchOf } from "./codex-mcp.policy.ts";
import { readCodexRolloutTail } from "./codex-rollout.adapter.ts";
import { runCodexSession } from "./codex-session.service.ts";
import { createCodexShutdown } from "./codex-shutdown.policy.ts";

/*
 * Bun-native process adapter for `seatd-pipe --codex`: spawns `codex app-server` over stdio JSON-RPC with
 * Desktop's MCP servers wired via `-c mcp_servers.<name>...`, and drives `runCodexSession` over stdin/stdout.
 */

type CodexProcess = Bun.Subprocess<"pipe", "pipe", "pipe">;

interface CodexResources {
  readonly children: Set<CodexProcess>;
  record: SessionRecordStore | undefined;
}

function writeStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

function logCodexStreamError(label: string, error: unknown): void {
  if (!isClosedPipeError(error)) {
    writeStderr(`seatd-pipe --codex: ${label}: ${describeError(error)}`);
  }
}

function startCodexProcess(
  start: CodexStartOptions,
  options: {
    readonly binary: string;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly children: Set<CodexProcess>;
  },
): { readonly connection: AcpConnection | undefined; readonly reason: string } {
  const codexBinary = Bun.which(options.binary) ?? options.binary;
  const mcpLaunch = codexMcpLaunchOf(start.mcpServers);
  const cmd: string[] = [codexBinary, "app-server", ...mcpLaunch.args];
  let proc: CodexProcess;
  try {
    proc = Bun.spawn({
      cmd,
      cwd: options.cwd,
      env: { ...stripChildCredentials(options.env), ...mcpLaunch.env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    return { connection: undefined, reason: `${options.binary} could not be started (${String(error)})` };
  }
  options.children.add(proc);
  void proc.exited.then(
    (): boolean => options.children.delete(proc),
    (error: unknown): void => {
      options.children.delete(proc);
      writeStderr(`seatd-pipe --codex: child exit watch failed: ${describeError(error)}`);
    },
  );
  const connection = createCodexChannel({
    stdin: proc.stdin,
    stdout: proc.stdout,
    stderr: proc.stderr,
    close: (): void => closeCodexProcess(proc),
    onError: writeStderr,
  });
  return { connection, reason: "" };
}

function closeCodexProcess(proc: CodexProcess): void {
  try {
    void Promise.resolve(proc.stdin.end()).catch((error: unknown) =>
      logCodexStreamError("closing child stdin failed", error),
    );
  } catch (error: unknown) {
    logCodexStreamError("closing child stdin failed", error);
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.kill();
  }
}

const SIGNAL_EXIT_BASE = 128;
const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"] as const;
// These signals use the same numbers on both of the supported hosts.
const SIGNAL_NUMBERS: ReadonlyMap<string, number> = signalNumbersOf("linux");

function stdinBytes(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
      next: async (): Promise<IteratorResult<Uint8Array>> => {
        const read = await reader.read();
        if (read.done) {
          return { value: undefined, done: true };
        }
        return { value: read.value, done: false };
      },
    }),
  };
}

function openCodexInput(signal: AbortSignal): Disposable & { readonly lines: AsyncIterable<string> } {
  const reader = Bun.stdin.stream().getReader();
  const end = (): void => {
    void reader
      .cancel()
      .catch((error: unknown) => logCodexStreamError("cancelling stdin reader failed", error));
  };
  signal.addEventListener("abort", end, { once: true });
  return {
    lines: linesOfBytes(stdinBytes(reader)),
    [Symbol.dispose](): void {
      signal.removeEventListener("abort", end);
      reader.releaseLock();
    },
  };
}

function watchSignals(begin: (code: number) => void): Disposable {
  const stops = STOP_SIGNALS.map((signal): (() => void) => {
    const number = SIGNAL_NUMBERS.get(signal);
    const listener = (): void => {
      if (number !== undefined) {
        begin(SIGNAL_EXIT_BASE + number);
      }
    };
    process.on(signal, listener);
    return (): void => {
      process.off(signal, listener);
    };
  });
  return {
    [Symbol.dispose](): void {
      for (const stop of stops) {
        stop();
      }
    },
  };
}

/** Once removal starts, finish any record write already in flight and never recreate it. */
function ownedRecord(store: SessionRecordStore): SessionRecordStore {
  let written: Promise<void> = Promise.resolve();
  let removed: Promise<void> | undefined;
  const remove = (): Promise<void> => store.remove();
  return {
    write(input: Parameters<SessionRecordStore["write"]>[0]): Promise<void> {
      if (removed !== undefined) {
        return removed;
      }
      written = written.then(() => store.write(input));
      return written;
    },
    remove(): Promise<void> {
      removed ??= written.then(remove, remove);
      return removed;
    },
  };
}

async function forceShutdown(resources: CodexResources): Promise<void> {
  for (const child of resources.children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  await resources.record?.remove();
}

function sessionFiles(options: {
  readonly cwd: string;
  readonly version: string;
  readonly env: Record<string, string | undefined>;
  readonly agyReads: ReturnType<typeof parseCodexBridgeConfig>["agyReads"];
}): Pick<ReturnType<typeof translatorFilesOf>, "transcriptPathOf" | "openTranscript"> & {
  readonly record: SessionRecordStore;
  readonly map: ReturnType<typeof createSessionMapStore>;
} {
  const { cwd, version, env, agyReads } = options;
  const files = translatorFilesOf(cwd, { env, agyState: createTranslatorAgyState(env.HOME, agyReads) });
  const record = ownedRecord(
    createSessionRecordStore({
      path: claudeSessionRecordPathOf(files.sessionsDir, process.pid),
      cwd,
      version,
      hostSessionId: env.CLAUDE_CODE_HOST_SESSION_ID,
      // The Codex bridge serves no peer socket, so its record names none whatever holds its seat.
      canNamePeerSocket: false,
    }),
  );
  const map = createSessionMapStore(files.sessionsDir, { filePrefix: "codex-map-" });
  return { record, map, transcriptPathOf: files.transcriptPathOf, openTranscript: files.openTranscript };
}

interface BridgeRunOptions {
  readonly resources: CodexResources;
  readonly lines: AsyncIterable<string>;
  readonly signal: AbortSignal;
}

function sessionDeps(
  config: {
    readonly bridge: ReturnType<typeof parseCodexBridgeConfig>;
    readonly launch: ReturnType<typeof parseClaudeArgs>;
  },
  options: Pick<BridgeRunOptions, "resources" | "signal">,
): CodexSessionDeps {
  const { bridge, launch } = config;
  const cwd = process.cwd();
  const files = sessionFiles({ cwd, version: launch.version, env: Bun.env, agyReads: bridge.agyReads });
  options.resources.record = files.record;
  return {
    cwd,
    prefix: bridge.prefix,
    launch,
    pid: process.pid,
    shutdown: options.signal,
    now: () => Date.now(),
    uuid: () => crypto.randomUUID(),
    writeLine: (line: JsonRecord): void => {
      process.stdout.write(`${JSON.stringify(line)}\n`);
    },
    log: writeStderr,
    startCodex: (start: CodexStartOptions): ReturnType<CodexSessionDeps["startCodex"]> => {
      if (options.signal.aborted) {
        return Promise.resolve({ connection: undefined, reason: "codex bridge is stopping" });
      }
      return Promise.resolve(
        startCodexProcess(start, {
          binary: bridge.binary,
          cwd,
          env: Bun.env,
          children: options.resources.children,
        }),
      );
    },
    startSdkBridge: startSdkMcpBridge,
    openTranscript: files.openTranscript,
    openSessionRecord: (): SessionRecordStore => files.record,
    sessionMap: files.map,
    listGatewayModels: () => fetchGatewayModelIds(Bun.env),
    readRolloutTail: readCodexRolloutTail,
    transcriptPathOf: files.transcriptPathOf,
  };
}

async function runCodexBridge(argv: readonly string[], options: BridgeRunOptions): Promise<void> {
  const bridge = parseCodexBridgeConfig(argv, Bun.env.HOME);
  const launch = parseClaudeArgs(bridge.restArgv, {
    fallbackVersion: await resolveFallbackClaudeVersion(bridge.restArgv, Bun.env),
  });
  if (options.signal.aborted) {
    return;
  }
  await runCodexSession(sessionDeps({ bridge, launch }, options), options.lines);
  if (options.signal.aborted) {
    await Promise.all([...options.resources.children].map((child) => child.exited));
  }
}

/** Runs one Codex bridge, bounded by the shutdown controller only after a signal. */
async function runCodex(argv: readonly string[]): Promise<number> {
  const resources: CodexResources = { children: new Set(), record: undefined };
  using shutdown = createCodexShutdown({
    schedule(ms: number, expire: () => void): () => void {
      const timer = setTimeout(expire, ms);
      return (): void => clearTimeout(timer);
    },
    force: (): Promise<void> => forceShutdown(resources),
  });
  using _signals = watchSignals(shutdown.begin);
  using input = openCodexInput(shutdown.signal);
  const running = runCodexBridge(argv, { resources, lines: input.lines, signal: shutdown.signal });
  await Promise.race([running, shutdown.forced]);
  return shutdown.exitCode();
}

export { runCodex, startCodexProcess };
