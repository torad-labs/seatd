import type {
  BrokerChannel,
  ConfinedProcess,
  ConfinementBackend,
  ConfinementBackendKind,
  ConfinementLaunchSpec,
} from "@seatd/host/confinement.port";
import { BROKER_FD_VARIABLE } from "@seatd/host/scope-variables";
import type { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import type { BrokerArtifact, BrokerBinding } from "../adapters/sqlite/broker-grants.sqlite.ts";
import { confinementBackend } from "../composition/platform.ts";
import { parseRequest } from "./broker-request.policy.ts";
import { type Capture, chunksOf, encodeOutput, readBoundedStream } from "./confined-stream.adapter.ts";
import { armDeadlineTimer, MAX_DELAY } from "./endpoint-wait.adapter.ts";

const FRAME_OVERHEAD_BYTES = 16_384;
const DEFAULT_MAX_ARTIFACT_BYTES = 262_144;
const STREAM_DRAIN_AFTER_EXIT_MS = 100;

interface ConfinedOsRunSpec {
  readonly binding: BrokerBinding;
  readonly launch: Omit<ConfinementLaunchSpec, "shouldAttachBroker">;
  readonly backend?: ConfinementBackend;
  /** The program root the workload belongs to, which keeps the journal of its pipe. */
  readonly root?: string;
}

interface ConfinedOsRunResult {
  readonly exitCode: number;
  readonly backend: ConfinementBackendKind;
  readonly artifact?: BrokerArtifact;
  readonly stdout: string;
  readonly stderr: string;
}

interface ConfinedOsSession {
  readonly pid: number;
  readonly backend: ConfinementBackendKind;
  readonly launchKey: string;
  readonly done: Promise<ConfinedOsRunResult>;
  revoke(): void;
}

interface BrokerContext {
  readonly channel: BrokerChannel;
  readonly broker: Broker;
  readonly binding: BrokerBinding;
  onArtifact(artifact: BrokerArtifact): void;
}

async function handleBrokerLine(line: string, context: BrokerContext): Promise<boolean> {
  const { channel, broker, binding, onArtifact } = context;
  try {
    const request = parseRequest(line);
    const { op } = request;
    if (op === "complete") {
      const artifact = broker.grants.completeBound(binding, request);
      onArtifact(artifact);
      await channel.write(`${JSON.stringify({ ok: true, op, artifact })}\n`);
    } else {
      const prior = broker.grants.claimBound(binding);
      if (prior === undefined) {
        const { run, realm, epoch, action, operationId } = binding;
        const claim = { run, realm, epoch, action, operationId };
        await channel.write(`${JSON.stringify({ ok: true, op, isReplayed: false, binding: claim })}\n`);
      } else {
        onArtifact(prior);
        const replay = { ok: true, op, isReplayed: true, artifact: prior };
        await channel.write(`${JSON.stringify(replay)}\n`);
      }
    }
    return true;
  } catch (error) {
    let message = "Broker request failed";
    if (error instanceof Error) {
      ({ message } = error);
    }
    try {
      if (!channel.isClosed) {
        await channel.write(`${JSON.stringify({ ok: false, error: message })}\n`);
      }
    } catch (writeError) {
      if (!channel.isClosed) {
        throw writeError;
      }
    }
    channel.close();
    return false;
  }
}

async function serveBrokerChannel(context: BrokerContext): Promise<void> {
  const { channel, binding } = context;
  const maxFrameBytes = (binding.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES) + FRAME_OVERHEAD_BYTES;
  const sessionDecoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";

  try {
    for await (const chunk of chunksOf(channel)) {
      buffer += sessionDecoder.decode(chunk, { stream: true });
      if (buffer.length > maxFrameBytes) {
        await channel.write(`${JSON.stringify({ ok: false, error: "Broker frame exceeds size limit" })}\n`);
        channel.close();
        return;
      }
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      const keepGoing = await lines
        .map((line) => line.trim())
        .filter(Boolean)
        .reduce<Promise<boolean>>(
          (prev, line) => prev.then((ok) => ok && handleBrokerLine(line, context)),
          Promise.resolve(true),
        );
      if (!keepGoing) {
        return;
      }
    }
  } finally {
    channel.close();
  }
}

/** Plain stdout is data. Only the host can choose the verdict and complete this claim. */
function processArtifact(
  broker: Broker,
  binding: BrokerBinding,
  options: { readonly exitCode: number; readonly stdout: Capture },
): BrokerArtifact {
  const { exitCode, stdout } = options;
  let outcome = "process.failed";
  if (exitCode === 0) {
    outcome = "process.ok";
  }
  const content = encodeOutput(stdout, {
    exitCode,
    outcome,
    limit: binding.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES,
  });
  return broker.grants.completeBound(binding, { kind: "json", content });
}

interface FinishOptions {
  readonly binding: BrokerBinding;
  readonly isPlain: boolean;
  readonly stop: AbortController;
  readonly stdoutRead: Promise<Capture>;
  readonly stderrRead: Promise<Capture>;
  readonly loop: Promise<void> | undefined;
  artifact(): BrokerArtifact | undefined;
}

async function finishProcess(
  proc: ConfinedProcess,
  broker: Broker,
  options: FinishOptions,
): Promise<ConfinedOsRunResult> {
  const { binding, isPlain, stop, stdoutRead, stderrRead, loop } = options;
  const channel = proc.broker;
  const exitCode = await proc.exited;
  const drain = setTimeout(() => stop.abort(), STREAM_DRAIN_AFTER_EXIT_MS);
  try {
    const [stdout, stderr] = await Promise.all([
      stdoutRead,
      stderrRead,
      loop?.catch((error: unknown): void => {
        if (channel?.isClosed !== true) {
          throw error;
        }
      }),
    ]);
    let artifact = options.artifact();
    if (isPlain) {
      stop.signal.throwIfAborted();
      artifact = processArtifact(broker, binding, { exitCode, stdout });
    }
    return {
      backend: proc.backend,
      exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      ...(artifact !== undefined && { artifact }),
    };
  } finally {
    clearTimeout(drain);
    if (!isPlain) {
      stop.abort();
    }
  }
}

function attachSession(
  proc: ConfinedProcess,
  broker: Broker,
  options: { readonly binding: BrokerBinding; readonly deadlineMs: number; readonly isPlain: boolean },
): ConfinedOsSession {
  const { binding, deadlineMs, isPlain } = options;
  const { launchKey } = binding;
  const channel = proc.broker;
  if (!isPlain && channel === undefined) {
    proc.kill();
    throw new Error(`Confinement backend did not attach ${BROKER_FD_VARIABLE}`);
  }
  const stop = new AbortController();
  const revoke = (): void => broker.revoke(launchKey);
  const detach = broker.grants.onRevoke(launchKey, () => {
    if (isPlain) {
      stop.abort();
      proc.kill();
      return;
    }
    channel?.close();
    proc.kill();
    stop.abort();
  });
  const stdoutRead = readBoundedStream(proc.stdout, stop.signal);
  const stderrRead = readBoundedStream(proc.stderr, stop.signal);
  let artifact: BrokerArtifact | undefined;
  const cancelTimer = armDeadlineTimer(deadlineMs, revoke);
  let loop: Promise<void> | undefined;
  if (!isPlain && channel !== undefined) {
    loop = serveBrokerChannel({
      channel,
      broker,
      binding,
      onArtifact(value: BrokerArtifact): void {
        artifact = value;
      },
    });
  }

  async function finish(): Promise<ConfinedOsRunResult> {
    try {
      return await finishProcess(proc, broker, {
        binding,
        isPlain,
        stop,
        stdoutRead,
        stderrRead,
        loop,
        artifact: (): BrokerArtifact | undefined => artifact,
      });
    } finally {
      cancelTimer();
      detach();
      channel?.close();
      if (isPlain) {
        revoke();
      }
    }
  }
  return { pid: proc.pid, backend: proc.backend, launchKey, done: finish(), revoke };
}

/**
 * Starts a real K3 OS-confined workload with a pre-connected `SEATD_BROKER_FD` socketpair
 * bound at creation to `(run, realm, launchKey, epoch)`. Fails closed before spawning if
 * OS confinement preflight fails.
 */
async function startConfinedOs(broker: Broker, spec: ConfinedOsRunSpec): Promise<ConfinedOsSession> {
  const backend = spec.backend ?? confinementBackend(spec.root);
  const availability = await backend.preflight();
  if (!availability.available) {
    throw new Error(`confinement_unavailable: ${availability.reason}`);
  }
  const nowMs = Date.now();
  const remainingMs = spec.binding.deadlineMs - nowMs;
  if (remainingMs <= 0) {
    throw new Error("Expired confined grant");
  }
  broker.grants.registerGrant(spec.binding);
  const timeoutMs = Math.min(spec.launch.timeoutMs ?? remainingMs, remainingMs);
  const deadlineMs = Math.min(spec.binding.deadlineMs, nowMs + Math.max(1, timeoutMs));
  const isPlain = spec.launch.stdin !== undefined;
  try {
    if (isPlain && broker.grants.claimBound(spec.binding) !== undefined) {
      throw new Error("Operation already completed; recover its bound artifact");
    }
    // Bun.spawn also uses a bounded native timeout. The session owns longer deadlines.
    const { timeoutMs: _timeoutMs, ...launch } = spec.launch;
    const proc = await backend.spawn({
      ...launch,
      ...(timeoutMs <= MAX_DELAY && { timeoutMs }),
      shouldAttachBroker: !isPlain,
    });
    return attachSession(proc, broker, { binding: spec.binding, deadlineMs, isPlain });
  } catch (error) {
    broker.revoke(spec.binding.launchKey);
    throw error;
  }
}

/** Runs a K3 OS-confined workload to completion and returns its exit code, streams, and committed artifact. */
async function runConfinedOs(broker: Broker, spec: ConfinedOsRunSpec): Promise<ConfinedOsRunResult> {
  return (await startConfinedOs(broker, spec)).done;
}

export type { ConfinedOsRunResult, ConfinedOsRunSpec, ConfinedOsSession };
export { runConfinedOs, startConfinedOs };
