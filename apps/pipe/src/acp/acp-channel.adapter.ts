import { stripChildCredentials } from "../child-credentials.policy.ts";
import type { AcpAnswer, AcpConnection, ClaudeLaunchArgs, JsonRecord, JsonValue } from "./acp.types.ts";
import type { AcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { bytesOfReadable, linesOfBytes } from "./acp-files.adapter.ts";
import { isJsonRecord, numberField, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Stdio JSON-RPC subprocess channel for `seatd-pipe --acp`: spawns an ACP-speaking binary, drains its stdout/stderr
 * streams line-by-line, and adapts requests/notifications/responses to `AcpConnection`.
 */

const BYPASS_MODE = "bypassPermissions";
const STDERR_TAIL_LIMIT = 4096;

interface AgyChannel {
  readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly encoder: TextEncoder;
  readonly pending: Map<number, PromiseWithResolvers<AcpAnswer>>;
  readonly queue: JsonRecord[];
  waiter: PromiseWithResolvers<IteratorResult<JsonRecord>> | undefined;
  isEnded: boolean;
  nextId: number;
  stderrTail: string;
}

function pushIncoming(channel: AgyChannel, message: JsonRecord): void {
  if (channel.waiter !== undefined) {
    const target = channel.waiter;
    channel.waiter = undefined;
    target.resolve({ value: message, done: false });
    return;
  }
  channel.queue.push(message);
}

function finishChannel(channel: AgyChannel): void {
  channel.isEnded = true;
  for (const deferred of channel.pending.values()) {
    deferred.resolve({ kind: "ended" });
  }
  channel.pending.clear();
  if (channel.waiter !== undefined) {
    const target = channel.waiter;
    channel.waiter = undefined;
    target.resolve({ value: undefined, done: true });
  }
}

function writeChannelJson(channel: AgyChannel, payload: JsonRecord): boolean {
  if (channel.isEnded) {
    return false;
  }
  try {
    // A child that exits between our isEnded check and its stdout EOF fails the write asynchronously (EPIPE);
    // the drain's EOF settles every pending request, so the rejection carries nothing left to handle.
    void Promise.resolve(
      channel.proc.stdin.write(channel.encoder.encode(`${JSON.stringify(payload)}\n`)),
    ).catch(() => undefined);
    void Promise.resolve(channel.proc.stdin.flush()).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

function handleAgyLine(channel: AgyChannel, line: string): void {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!isJsonRecord(parsed)) {
    return;
  }
  const id = numberField(parsed, "id");
  const method = stringField(parsed, "method");
  if (id !== undefined && method === undefined) {
    const deferred = channel.pending.get(id);
    if (deferred !== undefined) {
      channel.pending.delete(id);
      const result = recordField(parsed, "result");
      const errorRecord = recordField(parsed, "error");
      if (result === undefined) {
        deferred.resolve({
          kind: "refused",
          code: numberField(errorRecord, "code") ?? 0,
          message: stringField(errorRecord, "message") ?? "unknown error",
        });
      } else {
        deferred.resolve({ kind: "result", result });
      }
    }
    return;
  }
  pushIncoming(channel, parsed);
}

function startDrains(channel: AgyChannel): void {
  void (async (): Promise<void> => {
    try {
      for await (const line of linesOfBytes(bytesOfReadable(channel.proc.stdout))) {
        handleAgyLine(channel, line);
      }
    } finally {
      finishChannel(channel);
    }
  })();
  void (async (): Promise<void> => {
    try {
      for await (const line of linesOfBytes(bytesOfReadable(channel.proc.stderr))) {
        channel.stderrTail = `${channel.stderrTail}${line}\n`.slice(-STDERR_TAIL_LIMIT);
      }
    } catch {
      // Ignore stderr drain errors on process exit.
    }
  })();
}

function connectionOfChannel(channel: AgyChannel): AcpConnection {
  return {
    request: (method: string, params: JsonRecord): Promise<AcpAnswer> => {
      if (channel.isEnded) {
        return Promise.resolve({ kind: "ended" });
      }
      const id = channel.nextId;
      channel.nextId += 1;
      const deferred = Promise.withResolvers<AcpAnswer>();
      channel.pending.set(id, deferred);
      if (!writeChannelJson(channel, { jsonrpc: "2.0", id, method, params })) {
        channel.pending.delete(id);
        return Promise.resolve({ kind: "ended" });
      }
      return deferred.promise;
    },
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
    close: (): void => {
      try {
        void channel.proc.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      if (channel.proc.exitCode === null && channel.proc.signalCode === null) {
        channel.proc.kill();
      }
    },
  };
}

function createBunAcpConnection(
  launch: ClaudeLaunchArgs,
  options: {
    readonly bridge: AcpBridgeConfig;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
): { readonly connection: AcpConnection | undefined; readonly reason: string } {
  const { bridge } = options;
  const resolvedBinary = Bun.which(bridge.binary) ?? bridge.binary;
  const cmd: string[] = [resolvedBinary, ...bridge.binaryArgs];
  if (bridge.addDirFlag !== undefined) {
    for (const dir of launch.addDirs) {
      cmd.push(bridge.addDirFlag, dir);
    }
  }
  if (launch.permissionMode === BYPASS_MODE && bridge.bypassFlag !== undefined) {
    cmd.push(bridge.bypassFlag);
  }
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  try {
    proc = Bun.spawn({
      cmd,
      cwd: options.cwd,
      env: stripChildCredentials(options.env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    return {
      connection: undefined,
      reason: `${bridge.binary} could not be started (${String(error)})`,
    };
  }
  const channel: AgyChannel = {
    proc,
    encoder: new TextEncoder(),
    pending: new Map(),
    queue: [],
    waiter: undefined,
    isEnded: false,
    nextId: 1,
    stderrTail: "",
  };
  startDrains(channel);
  return { connection: connectionOfChannel(channel), reason: "" };
}

export { createBunAcpConnection };
