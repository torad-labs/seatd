import {
  EXACT_STOP_CAPABILITY,
  HOLDER_PROTOCOL_VERSION,
  OUTPUT_GAP_CAPABILITY,
  PROTECTED_CONTROL,
} from "@seatd/holder-protocol/holder-protocol";
import type { HostPlatform } from "@seatd/host/host-platform";
import type { HostService } from "@seatd/host/host-service.port";
import type { HeldLease, SocketLease } from "@seatd/host/socket-lease.port";
import { ownBuildIdentity } from "@seatd/protocol/build-identity";
import type { Environment } from "@seatd/protocol/variable-names";
import { createBunTerminalLauncher } from "#adapters/bun-terminal/terminal-launcher.adapter.ts";
import { createCryptoIdSource } from "#adapters/crypto-id-source/crypto-id-source.adapter.ts";
import { writeHolderToken } from "#adapters/host-files/holder-token.adapter.ts";
import { findLegacyProof, prepareRootFolder } from "#adapters/host-files/root-folder.adapter.ts";
import { sealSocketFile } from "#adapters/host-files/socket-file.adapter.ts";
import { createJsonLogger } from "#adapters/json-logger/json-logger.adapter.ts";
import {
  createStopSignals,
  type StopSignal,
  type StopSignals,
} from "#adapters/process-signals/stop-signals.adapter.ts";
import { createSystemClock } from "#adapters/system-clock/system-clock.adapter.ts";
import { createUnixSocketListener } from "#adapters/unix-socket/socket-listener.adapter.ts";
import type { TerminalEvidence } from "#features/terminals/terminal-evidence.port.ts";
import { createTerminalTable, type TerminalTable } from "#features/terminals/terminal-table.service.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { createHolderServer, type HolderServer } from "#server/holder-server.service.ts";
import { stopHolder } from "#server/holder-stop.service.ts";
import type { RunningListener } from "#server/socket-listener.port.ts";
import { type HolderConfig, loadHolderConfig } from "./holder-config.ts";
import { type HolderHost, holderInspector, hostPlatform } from "./platform.ts";

/*
 * The holder's root (doc 20 section 3): it reads the settings, makes the root folder 0700, takes the root's lease,
 * writes `holder.token`, listens on `holder.sock`, and tells its service manager it is ready. On SIGTERM or SIGINT it stops every
 * terminal and exits 0. A start that cannot finish exits 1, having released what it took.
 */

/** The token a controller presents, as 64 hex characters. */
const TOKEN_BYTES = 32;

interface Running {
  readonly config: HolderConfig;
  readonly lease: HeldLease;
  readonly table: TerminalTable;
  readonly server: HolderServer;
  readonly listener: RunningListener;
}

interface Base {
  readonly peers: ReturnType<typeof holderInspector>;
  /** What this holder can prove about its terminals' input, chosen once for its platform: none on macOS. */
  readonly evidence: TerminalEvidence | undefined;
  /** The service manager that runs the holder, if one does, told it is ready and stopping. */
  readonly service: HostService;
  /** One holder per root: the lease on `holder.sock`, which the host gives back when the holder dies. */
  readonly lease: SocketLease;
  readonly env: Environment;
  readonly pid: number;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly ids: IdSource;
}

function _reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function _configured(base: Base): Result<HolderConfig, string> {
  const config = loadHolderConfig(base.env, findLegacyProof);
  if (!config.ok) {
    return config;
  }
  try {
    prepareRootFolder(config.value.root);
  } catch (error) {
    return err(`the root ${config.value.root} cannot be made owner-only: ${_reasonOf(error)}`);
  }
  return config;
}

/** Takes the root's lease, writes the token, and listens, releasing what it took when a step fails. */
async function _started(base: Base, config: HolderConfig): Promise<Result<Running, string>> {
  const lease = await base.lease.acquire(config.socketPath);
  if (!lease.ok) {
    return err(lease.error.detail);
  }
  const token = base.ids.token(TOKEN_BYTES);
  const written = writeHolderToken({ path: config.tokenPath, token, ids: base.ids, logger: base.logger });
  if (!written.ok) {
    await lease.value[Symbol.asyncDispose]();
    return err(`${written.error.path} cannot be written: ${written.error.reason}`);
  }
  const { logger, clock } = base;
  const table = createTerminalTable({
    facts: base.peers.facts,
    launcher: createBunTerminalLauncher({ evidence: base.evidence, clock, logger }),
    clock,
    logger,
    replayBytes: config.replayBytes,
  });
  const server = createHolderServer({
    table,
    clock,
    logger,
    token,
    protocol: HOLDER_PROTOCOL_VERSION,
    // What the evidence can prove is what the holder offers, so the list and the answers cannot disagree.
    capabilities: [
      ...(base.evidence?.capabilities ?? []),
      EXACT_STOP_CAPABILITY,
      OUTPUT_GAP_CAPABILITY,
      PROTECTED_CONTROL,
    ],
    identity: { pid: base.pid, instance: base.ids.uuid(), startedAt: clock.now() },
    build: ownBuildIdentity(Bun.version),
    replayBytes: config.replayBytes,
  });
  const listener = await createUnixSocketListener({
    seal: sealSocketFile,
    controller: { ...base.peers, token, liveStarts: table.liveStarts },
  }).listen({
    socketPath: config.socketPath,
    handler: server,
  });
  if (!listener.ok) {
    await lease.value[Symbol.asyncDispose]();
    return err(listener.error.reason);
  }
  return ok({ config, lease: lease.value, table, server, listener: listener.value });
}

/** Settles on the first SIGTERM or SIGINT. Each later one is logged, since the stop is already under way. */
function _stopAsked(signals: StopSignals, logger: Logger): Promise<StopSignal> {
  let isAsked = false;
  return new Promise<StopSignal>((settle: (signal: StopSignal) => void): void => {
    signals.onStop((signal: StopSignal): void => {
      if (isAsked) {
        logger.info("the holder is stopping already", { signal });
        return;
      }
      isAsked = true;
      settle(signal);
    });
  });
}

async function _served(base: Base, running: Running, signals: StopSignals): Promise<void> {
  const { logger, clock } = base;
  const stopAsked = _stopAsked(signals, logger);
  logger.info("the holder is listening", {
    socket: running.config.socketPath,
    replayBytes: running.config.replayBytes,
    pid: base.pid,
    isManaged: base.service.isManaged,
  });
  const ready = await base.service.ready();
  if (!ready.ok) {
    logger.error("the service manager was not told the holder is ready", { reason: ready.error.reason });
  }
  const signal = await stopAsked;
  logger.info("the holder was told to stop", { signal });
  const stopping = await base.service.stopping();
  if (!stopping.ok) {
    logger.error("the service manager was not told the holder is stopping", {
      reason: stopping.error.reason,
    });
  }
  await stopHolder({ table: running.table, server: running.server, clock, logger });
  await running.listener.stop();
  await running.lease[Symbol.asyncDispose]();
  logger.info("the holder stopped");
}

/** 0 once the holder stopped as asked, 1 when it could not start. */
export type HolderExitCode = 0 | 1;

export interface HolderStart {
  /** The process's environment, as `main.ts` read it. */
  readonly env: Environment;
  readonly pid: number;
  /** The terminal evidence for the platform the holder runs on: `terminalEvidence` in platform.ts. */
  evidenceFor(platform: HostPlatform): TerminalEvidence | undefined;
  /** The service manager and the lease for the platform the holder runs on: `holderHost` in platform.ts. */
  hostFor(
    platform: HostPlatform,
    start: { readonly env: Environment; readonly pid: number },
  ): Result<HolderHost, string>;
}

/** Runs the holder until it is told to stop. Settles with the code the process exits with. */
export async function runHolder(start: HolderStart): Promise<HolderExitCode> {
  const logger = createJsonLogger({ sink: Bun.stderr, level: "info" });
  const platform = hostPlatform();
  if (!platform.ok) {
    logger.error("the holder cannot start", { reason: platform.error });
    return 1;
  }
  const host = start.hostFor(platform.value, { env: start.env, pid: start.pid });
  if (!host.ok) {
    logger.error("the holder cannot start", { reason: host.error });
    return 1;
  }
  const base: Base = {
    peers: holderInspector(platform.value),
    env: start.env,
    pid: start.pid,
    evidence: start.evidenceFor(platform.value),
    service: host.value.service,
    lease: host.value.lease,
    logger,
    clock: createSystemClock(),
    ids: createCryptoIdSource(),
  };
  using signals = createStopSignals();
  signals.onFatal((failure: unknown): void => {
    logger.error("an uncaught failure reached the holder, which keeps every terminal and goes on", {
      failure,
    });
  });
  const config = _configured(base);
  if (!config.ok) {
    logger.error("the holder cannot start", { reason: config.error });
    return 1;
  }
  const running = await _started(base, config.value);
  if (!running.ok) {
    logger.error("the holder cannot start", { reason: running.error });
    return 1;
  }
  await _served(base, running.value, signals);
  return 0;
}
