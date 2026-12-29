import { signalNumbersOf } from "@seatd/host/signal-numbers";
import type { JsonRecord, SessionRecordStore } from "../acp/acp.types.ts";
import { createTranslatorAgyState } from "../acp/acp-agy-state.adapter.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { parseCodexBridgeConfig } from "../acp/acp-bridge-config.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import {
  claudeSessionRecordPathOf,
  createSessionMapStore,
  translatorFilesOf,
} from "../acp/acp-files.adapter.ts";
import { forkedLaunchOf } from "../acp/acp-fork.service.ts";
import { fetchGatewayModelIds } from "../acp/acp-gateway-models.adapter.ts";
import { startSdkMcpBridge } from "../acp/acp-mcp-bridge.adapter.ts";
import { createSessionRecordStore } from "../acp/acp-session-record.adapter.ts";
import { resolveFallbackClaudeVersion } from "../acp/acp-version.adapter.ts";
import type { AttachedFile } from "../acp/agy-connection.types.ts";
import { removeAttachedSync, saveAttachedSync } from "../adapters/host-files/attached-files.adapter.ts";
import { realFolderOf } from "../adapters/host-files/real-place.adapter.ts";
import { stripChildCredentials } from "../child-credentials.policy.ts";
import { hostProcesses, signalsOver } from "../composition/platform.ts";
import type { CodexConnection, CodexSessionDeps, CodexStartOptions } from "./codex.types.ts";
import { createCodexChannel } from "./codex-channel.adapter.ts";
import { codexMcpLaunchOf } from "./codex-mcp.policy.ts";
import {
  type CodexProcess,
  closeCodexProcess,
  openCodexInput,
  ownedRecord,
  writeCodexStderr,
} from "./codex-process-io.adapter.ts";
import { readCodexRolloutTail } from "./codex-rollout.adapter.ts";
import { runCodexSession } from "./codex-session.service.ts";
import { createCodexShutdown } from "./codex-shutdown.policy.ts";
import { createTerminalEnder } from "./codex-terminal-stop.adapter.ts";

/*
 * Bun-native process adapter for `seatd-pipe --codex`: spawns `codex app-server` over stdio JSON-RPC with
 * Desktop's MCP servers wired via `-c mcp_servers.<name>...`, and drives `runCodexSession` over stdin/stdout.
 */

interface CodexResources {
  readonly children: Set<CodexProcess>;
  /** The folder of the files the person attaches, made with the first one and removed with the session. */
  readonly attached: string;
  record: SessionRecordStore | undefined;
}

function startCodexProcess(
  start: CodexStartOptions,
  options: {
    readonly binary: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly children: Set<CodexProcess>;
    readonly closeKillGraceMs?: number | undefined;
    readonly requestTimeoutMs?: number | undefined;
  },
): { readonly connection: CodexConnection | undefined; readonly reason: string } {
  const codexBinary = Bun.which(options.binary) ?? options.binary;
  const mcpLaunch = codexMcpLaunchOf(start.mcpServers, options.env, start.desktopServers);
  const cmd: string[] = [codexBinary, "app-server", ...mcpLaunch.args];
  let proc: CodexProcess;
  try {
    proc = Bun.spawn({
      cmd,
      cwd: start.cwd,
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
      writeCodexStderr(`seatd-pipe --codex: child exit watch failed: ${describeError(error)}`);
    },
  );
  const channel = createCodexChannel({
    stdin: proc.stdin,
    stdout: proc.stdout,
    stderr: proc.stderr,
    exited: proc.exited,
    requestTimeoutMs: options.requestTimeoutMs,
    close: (): void => closeCodexProcess(proc, { killGraceMs: options.closeKillGraceMs }),
    onError: writeCodexStderr,
  });
  const facts = hostProcesses();
  if (facts === undefined) {
    return { connection: channel, reason: "" };
  }
  const host = { facts, signals: signalsOver(facts) };
  const connection: CodexConnection = {
    ...channel,
    endTerminal: createTerminalEnder(host, proc.pid),
  };
  return { connection, reason: "" };
}

const SIGNAL_EXIT_BASE = 128;
const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"] as const;
// These signals use the same numbers on both of the supported hosts.
const SIGNAL_NUMBERS: ReadonlyMap<string, number> = signalNumbersOf("linux");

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
}): Pick<ReturnType<typeof translatorFilesOf>, "transcriptPathOf" | "openTranscript" | "moveSession"> & {
  readonly record: SessionRecordStore;
  readonly map: ReturnType<typeof createSessionMapStore>;
} {
  const { cwd, version, env } = options;
  const files = translatorFilesOf(cwd, { env, agyState: createTranslatorAgyState(env.HOME) });
  const record = ownedRecord(
    createSessionRecordStore({
      path: claudeSessionRecordPathOf(files.sessionsDir, process.pid),
      get cwd(): string {
        return files.cwd;
      },
      version,
      hostSessionId: env.CLAUDE_CODE_HOST_SESSION_ID,
      // The Codex bridge serves no peer socket, so its record names none whatever holds its seat.
      canNamePeerSocket: false,
    }),
  );
  const map = createSessionMapStore(files.sessionsDir, {
    filePrefix: "codex-map-",
    log: writeCodexStderr,
  });
  const { transcriptPathOf, openTranscript, moveSession } = files;
  return { record, map, transcriptPathOf, openTranscript, moveSession };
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
  const files = sessionFiles({ cwd, version: launch.version, env: Bun.env });
  options.resources.record = files.record;
  return {
    cwd,
    home: Bun.env.HOME,
    prefix: bridge.prefix,
    launch,
    pid: process.pid,
    hostSessionId: Bun.env.CLAUDE_CODE_HOST_SESSION_ID,
    shutdown: options.signal,
    now: () => Date.now(),
    uuid: () => crypto.randomUUID(),
    writeLine: (line: JsonRecord): void => {
      process.stdout.write(`${JSON.stringify(line)}\n`);
    },
    log: writeCodexStderr,
    realFolderOf,
    saveAttached: (file: AttachedFile): string => saveAttachedSync(options.resources.attached, file),
    moveSession: files.moveSession,
    startCodex: (start: CodexStartOptions): ReturnType<CodexSessionDeps["startCodex"]> => {
      if (options.signal.aborted) {
        return Promise.resolve({ connection: undefined, reason: "codex bridge is stopping" });
      }
      return Promise.resolve(
        startCodexProcess(start, {
          binary: bridge.binary,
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
  const deps = sessionDeps({ bridge, launch }, options);
  await runCodexSession({ ...deps, launch: await forkedLaunchOf(launch, deps) }, options.lines);
  if (options.signal.aborted) {
    await Promise.all([...options.resources.children].map((child) => child.exited));
  }
}

/** Runs one Codex bridge, bounded by the shutdown controller only after a signal. */
async function runCodex(argv: readonly string[]): Promise<number> {
  const runtimeDir = Bun.env.XDG_RUNTIME_DIR ?? Bun.env.TMPDIR ?? "/tmp";
  const attached = `${runtimeDir}/seatd-pipe-attached-${crypto.randomUUID()}`;
  const resources: CodexResources = { children: new Set(), attached, record: undefined };
  using _attached = { [Symbol.dispose]: (): void => removeAttachedSync(attached) };
  using shutdown = createCodexShutdown({
    schedule(ms: number, expire: () => void): () => void {
      const timer = setTimeout(expire, ms);
      return (): void => clearTimeout(timer);
    },
    force: (): Promise<void> => forceShutdown(resources),
  });
  using _signals = watchSignals(shutdown.begin);
  using input = openCodexInput(Bun.stdin.stream(), shutdown.signal);
  const running = runCodexBridge(argv, { resources, lines: input.lines, signal: shutdown.signal });
  await Promise.race([running, shutdown.forced]);
  return shutdown.exitCode();
}

export { runCodex, startCodexProcess };
