import { ownBuildIdentity, starterBuildEntry } from "@seatd/protocol/build-identity";
import { stripChildCredentials } from "../child-credentials.policy.ts";
import { hostBootId, hostPidDomain, hostProcesses } from "../composition/platform.ts";
import type { AcpAnswer, AcpConnection, ClaudeLaunchArgs, JsonRecord, JsonValue } from "./acp.types.ts";
import { type AgyChildren, processAgyChildren } from "./acp-agy-children.adapter.ts";
import type { AcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import {
  type AgyChannel,
  closeChannel,
  sendChannelJson,
  startChannelDrains,
  writeChannelJson,
} from "./acp-channel-io.adapter.ts";
import {
  unwitnessedCommandStops,
  type WitnessLaunches,
  witnessLaunchesOf,
} from "./acp-command-stop.adapter.ts";
import { type LaunchWitness, processGenerations } from "./acp-launch-witness.adapter.ts";

/*
 * Stdio JSON-RPC subprocess channel for `seatd-pipe --acp`: spawns an ACP-speaking binary, bounds non-prompt
 * control RPCs, and adapts requests/notifications/responses to `AcpConnection`.
 */

const BYPASS_MODE = "bypassPermissions";
const DEFAULT_CONTROL_TIMEOUT_MS = 60_000;
const PROMPT_METHOD = "session/prompt";
const PATH_VARIABLE = "PATH";
/** This translator's build, which the agent passes on to the launch hook it runs (build-identity.ts). */
const STARTER_ENV: Readonly<Record<string, string>> = Object.fromEntries([
  starterBuildEntry(ownBuildIdentity(Bun.version)),
]);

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

function connectionOfChannel(channel: AgyChannel, witness: LaunchWitness | undefined): AcpConnection {
  const launches = launchesOf(witness, logToStderr);
  return {
    // The witness was made for this connection and names it; a connection with none takes the process's next.
    generation: witness?.generation ?? processGenerations.next(),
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
    notifyFlushed: async (method: string, params: JsonRecord): Promise<boolean> =>
      await sendChannelJson(channel, { jsonrpc: "2.0", method, params }),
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
    launches,
    kill: (): void => {
      // The handle is the child this channel spawned. A command the agent runs leads a group of its own.
      channel.proc.kill("SIGKILL");
    },
    close: (): void => {
      closeChannel(channel);
      // A stop still watching a command it signalled watches no longer through this connection.
      launches.close();
      // The agent's shells that outlive it find no hook or shim then: a shim that finds none runs its shell as it
      // is. The records of a command Desktop is still shown a row for are kept by the process's witnesses.
      witness?.close();
    },
  };
}

/** The one line channel-side failures share with the other stderr diagnostics. */
function logToStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

/** The witness of this connection bounds what a stop may signal; no witness at all refuses rather than guesses. */
function launchesOf(witness: LaunchWitness | undefined, log: (line: string) => void): WitnessLaunches {
  if (witness === undefined) {
    return unwitnessedCommandStops;
  }
  return witnessLaunchesOf({
    witnessDir: witness.dir,
    facts: hostProcesses,
    origin: witness.origin,
    host: { pidDomain: hostPidDomain(), bootId: hostBootId() },
    log,
  });
}

function createBunAcpConnection(
  launch: ClaudeLaunchArgs,
  options: {
    readonly bridge: AcpBridgeConfig;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly controlTimeoutMs?: number | undefined;
    /**
     * The connection's own launch witness, for an agent that takes folders. It is the connection's from here: closed
     * with it, or at once when the agent cannot be started.
     */
    readonly witness?: LaunchWitness | undefined;
    /** The folder the agent reads the session's MCP servers from, for an agent that takes folders. */
    readonly mcpFolder?: string | undefined;
    /** Where the agent is held until its exit is seen; this process's own children unless given. */
    readonly children?: AgyChildren | undefined;
  },
): { readonly connection: AcpConnection | undefined; readonly reason: string } {
  const { bridge } = options;
  const children = options.children ?? processAgyChildren;
  if (!children.mayStart()) {
    // The launcher is gone and every agent was ended with it: nobody is left to read what another would say.
    options.witness?.close();
    return { connection: undefined, reason: `${bridge.binary} was not started: the launcher is gone` };
  }
  let { env } = options;
  const cmd: string[] = [Bun.which(bridge.binary) ?? bridge.binary, ...bridge.binaryArgs];
  if (bridge.addDirFlag !== undefined) {
    for (const dir of launch.addDirs) {
      cmd.push(bridge.addDirFlag, dir);
    }
  }
  if (options.witness !== undefined && bridge.addDirFlag !== undefined) {
    cmd.push(bridge.addDirFlag, options.witness.dir);
    if (env.PATH !== undefined) {
      env = { ...env, [PATH_VARIABLE]: `${options.witness.binDir}:${env.PATH}` };
    }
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
      // agy runs this build's launch hook, which says when it is another build than this translator.
      env: { ...stripChildCredentials(env), ...STARTER_ENV },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    options.witness?.close();
    return { connection: undefined, reason: `${bridge.binary} could not be started (${String(error)})` };
  }
  // Held from here, whatever becomes of its connection, until its exit is seen.
  children.own(proc);
  return { connection: createAcpChannel(proc, options.controlTimeoutMs, options.witness), reason: "" };
}

function createAcpChannel(
  proc: AgyChannel["proc"],
  controlTimeoutMs?: number,
  witness?: LaunchWitness,
): AcpConnection {
  const channel: AgyChannel = {
    proc,
    encoder: new TextEncoder(),
    pending: new Map(),
    queue: [],
    ended: Promise.withResolvers<false>(),
    controlTimeoutMs: controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS,
    waiter: undefined,
    exitGraceTimer: undefined,
    killTimer: undefined,
    isEnded: false,
    isClosing: false,
    nextId: 1,
    stderrTail: "",
  };
  startChannelDrains(channel);
  return connectionOfChannel(channel, witness);
}

export { createAcpChannel, createBunAcpConnection };
