import { stripChildCredentials } from "../child-credentials.policy.ts";
import type { AcpAnswer, AcpConnection, ClaudeLaunchArgs, JsonRecord, JsonValue } from "./acp.types.ts";
import type { AcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import {
  type AgyChannel,
  closeChannel,
  startChannelDrains,
  writeChannelJson,
} from "./acp-channel-io.adapter.ts";

/*
 * Stdio JSON-RPC subprocess channel for `seatd-pipe --acp`: spawns an ACP-speaking binary, bounds non-prompt
 * control RPCs, and adapts requests/notifications/responses to `AcpConnection`.
 */

const BYPASS_MODE = "bypassPermissions";
const DEFAULT_CONTROL_TIMEOUT_MS = 60_000;
const PROMPT_METHOD = "session/prompt";
const PATH_VARIABLE = "PATH";

function requestOnChannel(channel: AgyChannel, method: string, params: JsonRecord): Promise<AcpAnswer> {
  if (channel.isEnded) {
    return Promise.resolve({ kind: "ended" });
  }
  const id = channel.nextId;
  channel.nextId += 1;
  const deferred = Promise.withResolvers<AcpAnswer>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (method !== PROMPT_METHOD && channel.controlTimeoutMs > 0) {
    timer = setTimeout(() => {
      if (!channel.pending.delete(id)) {
        return;
      }
      process.stderr.write(
        `seatd-pipe: ACP control RPC "${method}" timed out after ${channel.controlTimeoutMs}ms; closing child\n`,
      );
      deferred.resolve({ kind: "ended" });
      closeChannel(channel);
    }, channel.controlTimeoutMs);
    timer.unref();
  }
  channel.pending.set(id, { deferred, timer });
  if (!writeChannelJson(channel, { jsonrpc: "2.0", id, method, params })) {
    channel.pending.delete(id);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    return Promise.resolve({ kind: "ended" });
  }
  return deferred.promise;
}

function connectionOfChannel(channel: AgyChannel): AcpConnection {
  return {
    request: (method: string, params: JsonRecord): Promise<AcpAnswer> =>
      requestOnChannel(channel, method, params),
    post: (method: string, params: JsonRecord): number | undefined => {
      const id = channel.nextId;
      channel.nextId += 1;
      if (!writeChannelJson(channel, { jsonrpc: "2.0", id, method, params })) {
        return undefined;
      }
      return id;
    },
    notify: (method: string, params: JsonRecord): boolean =>
      writeChannelJson(channel, { jsonrpc: "2.0", method, params }),
    respond: (id: JsonValue, result: JsonRecord): boolean =>
      writeChannelJson(channel, { jsonrpc: "2.0", id, result }),
    refuse: (id: JsonValue, failure: { readonly code: number; readonly message: string }): boolean =>
      writeChannelJson(channel, {
        jsonrpc: "2.0",
        id,
        error: { code: failure.code, message: failure.message },
      }),
    incoming: (): AsyncIterable<JsonRecord> => ({
      [Symbol.asyncIterator]: (): AsyncIterator<JsonRecord> => ({
        next: (): Promise<IteratorResult<JsonRecord>> => {
          const buffered = channel.queue.shift();
          if (buffered !== undefined) {
            return Promise.resolve({ value: buffered, done: false });
          }
          if (channel.isEnded) {
            return Promise.resolve({ value: undefined, done: true });
          }
          const nextWaiter = Promise.withResolvers<IteratorResult<JsonRecord>>();
          channel.waiter = nextWaiter;
          return nextWaiter.promise;
        },
      }),
    }),
    lastWords: (): string => channel.stderrTail,
    close: (): void => closeChannel(channel),
  };
}

function createBunAcpConnection(
  launch: ClaudeLaunchArgs,
  options: {
    readonly bridge: AcpBridgeConfig;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly controlTimeoutMs?: number | undefined;
    /** The launch witness's folder and shims (`acp-launch-witness.adapter.ts`), for an agent that takes folders. */
    readonly witness?: { readonly dir: string; readonly binDir: string } | undefined;
    /** The folder the agent reads the session's MCP servers from, for an agent that takes folders. */
    readonly mcpFolder?: string | undefined;
  },
): { readonly connection: AcpConnection | undefined; readonly reason: string } {
  const { bridge } = options;
  let { env } = options;
  const cmd: string[] = [Bun.which(bridge.binary) ?? bridge.binary, ...bridge.binaryArgs];
  if (bridge.addDirFlag !== undefined) {
    for (const dir of launch.addDirs) {
      cmd.push(bridge.addDirFlag, dir);
    }
  }
  if (options.witness !== undefined && bridge.addDirFlag !== undefined) {
    cmd.push(bridge.addDirFlag, options.witness.dir);
    env = { ...env, [PATH_VARIABLE]: `${options.witness.binDir}:${env.PATH ?? ""}` };
  }
  if (options.mcpFolder !== undefined && bridge.addDirFlag !== undefined) {
    cmd.push(bridge.addDirFlag, options.mcpFolder);
  }
  if (launch.permissionMode === BYPASS_MODE && bridge.bypassFlag !== undefined) {
    cmd.push(bridge.bypassFlag);
  }
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    proc = Bun.spawn({
      cmd,
      cwd: options.cwd,
      env: stripChildCredentials(env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    return { connection: undefined, reason: `${bridge.binary} could not be started (${String(error)})` };
  }
  const channel: AgyChannel = {
    proc,
    encoder: new TextEncoder(),
    pending: new Map(),
    queue: [],
    controlTimeoutMs: options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS,
    waiter: undefined,
    exitGraceTimer: undefined,
    killTimer: undefined,
    isEnded: false,
    isClosing: false,
    nextId: 1,
    stderrTail: "",
  };
  startChannelDrains(channel);
  return { connection: connectionOfChannel(channel), reason: "" };
}

export { createBunAcpConnection };
