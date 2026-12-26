import type {
  BrokerChannel,
  ConfinementBackend,
  ConfinementBackendKind,
  ConfinementLaunchSpec,
} from "@seatd/host/confinement.port";
import { BROKER_FD_VARIABLE } from "@seatd/host/scope-variables";
import type { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import type {
  BrokerArtifact,
  BrokerArtifactKind,
  BrokerBinding,
} from "../adapters/sqlite/broker-grants.sqlite.ts";
import { confinementBackend } from "../composition/platform.ts";

const FRAME_OVERHEAD_BYTES = 16_384;
const DEFAULT_MAX_ARTIFACT_BYTES = 262_144;

interface ConfinedOsRunSpec {
  readonly binding: BrokerBinding;
  readonly launch: Omit<ConfinementLaunchSpec, "shouldAttachBroker">;
  readonly backend?: ConfinementBackend;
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

type BrokerRequest =
  | { readonly op: "claim" }
  | {
      readonly op: "complete";
      readonly kind: BrokerArtifactKind;
      readonly content: string;
      readonly mediaType?: string;
      readonly path?: string;
    };

interface RawRequest {
  readonly op?: unknown;
  readonly kind?: unknown;
  readonly content?: unknown;
  readonly mediaType?: unknown;
  readonly path?: unknown;
}

function parseRequest(line: string): BrokerRequest {
  const parsed: unknown = JSON.parse(line);
  if (parsed === null || typeof parsed !== "object") {
    throw new Error("Malformed broker request");
  }
  const { op, kind, content, mediaType, path }: RawRequest = parsed;
  if (op === "claim") {
    return { op: "claim" };
  }
  if (op === "complete") {
    if ((kind !== "text" && kind !== "json" && kind !== "file") || typeof content !== "string") {
      throw new Error("Malformed broker complete request");
    }
    return {
      op: "complete",
      kind,
      content,
      ...(typeof mediaType === "string" && { mediaType }),
      ...(typeof path === "string" && { path }),
    };
  }
  throw new Error(`Unsupported broker operation: ${String(op)}`);
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const textDecoder = new TextDecoder("utf-8");
  let output = "";
  for await (const chunk of stream) {
    output += textDecoder.decode(chunk, { stream: true });
  }
  return output + textDecoder.decode();
}

async function handleBrokerLine(
  line: string,
  context: {
    readonly channel: BrokerChannel;
    readonly broker: Broker;
    readonly binding: BrokerBinding;
    onArtifact(artifact: BrokerArtifact): void;
  },
): Promise<boolean> {
  const { channel, broker, binding, onArtifact } = context;
  try {
    const request = parseRequest(line);
    if (request.op === "claim") {
      const prior = broker.claimBound(binding);
      if (prior === undefined) {
        await channel.write(
          `${JSON.stringify({
            ok: true,
            op: "claim",
            isReplayed: false,
            binding: {
              run: binding.run,
              realm: binding.realm,
              epoch: binding.epoch,
              action: binding.action,
              operationId: binding.operationId,
            },
          })}\n`,
        );
      } else {
        onArtifact(prior);
        await channel.write(
          `${JSON.stringify({ ok: true, op: "claim", isReplayed: true, artifact: prior })}\n`,
        );
      }
      return true;
    }
    const artifact = broker.completeBound(binding, request);
    onArtifact(artifact);
    await channel.write(`${JSON.stringify({ ok: true, op: "complete", artifact })}\n`);
    return true;
  } catch (error) {
    let message = "Broker request failed";
    if (error instanceof Error) {
      ({ message } = error);
    }
    if (!channel.isClosed) {
      await channel
        .write(`${JSON.stringify({ ok: false, error: message })}\n`)
        .catch((writeError: unknown) => {
          if (!channel.isClosed) {
            throw writeError;
          }
        });
    }
    channel.close();
    return false;
  }
}

function chunksOf(channel: BrokerChannel): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
      async next(): Promise<IteratorResult<Uint8Array>> {
        if (channel.isClosed) {
          return { done: true, value: undefined };
        }
        const chunk = await channel.read();
        if (chunk === null) {
          return { done: true, value: undefined };
        }
        return { done: false, value: chunk };
      },
    }),
  };
}

async function serveBrokerChannel(
  channel: BrokerChannel,
  broker: Broker,
  options: { readonly binding: BrokerBinding; onArtifact(artifact: BrokerArtifact): void },
): Promise<void> {
  const maxFrameBytes =
    (options.binding.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES) + FRAME_OVERHEAD_BYTES;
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
      const nonEmpty = lines.map((line) => line.trim()).filter((line) => line.length > 0);
      const keepGoing = await nonEmpty.reduce<Promise<boolean>>(
        (prev, line) =>
          prev.then((ok) => {
            if (!ok) {
              return false;
            }
            return handleBrokerLine(line, {
              channel,
              broker,
              binding: options.binding,
              onArtifact: options.onArtifact,
            });
          }),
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

function attachBrokerSession(
  proc: Awaited<ReturnType<ConfinementBackend["spawn"]>>,
  broker: Broker,
  options: { readonly binding: BrokerBinding; readonly timeoutMs: number },
): ConfinedOsSession {
  const channel = proc.broker;
  if (channel === undefined) {
    proc.kill();
    throw new Error(`Confinement backend did not attach ${BROKER_FD_VARIABLE}`);
  }
  let committedArtifact: BrokerArtifact | undefined;
  const unregisterRevoke = broker.onRevoke(options.binding.launchKey, () => {
    channel.close();
    proc.kill();
  });
  const timer = setTimeout(() => {
    broker.revokeGrant(options.binding.launchKey);
  }, options.timeoutMs);
  const brokerLoop = serveBrokerChannel(channel, broker, {
    binding: options.binding,
    onArtifact(artifact: BrokerArtifact): void {
      committedArtifact = artifact;
    },
  });
  const done = Promise.all([
    proc.exited,
    readStreamText(proc.stdout),
    readStreamText(proc.stderr),
    brokerLoop.catch((error: unknown): void => {
      if (!channel.isClosed) {
        throw error;
      }
    }),
  ])
    .then(
      ([exitCode, stdout, stderr]): ConfinedOsRunResult => ({
        exitCode,
        backend: proc.backend,
        ...(committedArtifact !== undefined && { artifact: committedArtifact }),
        stdout,
        stderr,
      }),
    )
    .finally(() => {
      clearTimeout(timer);
      unregisterRevoke();
      channel.close();
    });
  return {
    pid: proc.pid,
    backend: proc.backend,
    launchKey: options.binding.launchKey,
    done,
    revoke(): void {
      broker.revokeGrant(options.binding.launchKey);
    },
  };
}

/**
 * Starts a real K3 OS-confined workload with a pre-connected `SEATD_BROKER_FD` socketpair
 * bound at creation to `(run, realm, launchKey, epoch)`. Fails closed before spawning if
 * OS confinement preflight fails.
 */
async function startConfinedOs(broker: Broker, spec: ConfinedOsRunSpec): Promise<ConfinedOsSession> {
  const backend = spec.backend ?? confinementBackend();
  const availability = await backend.preflight();
  if (!availability.available) {
    throw new Error(`confinement_unavailable: ${availability.reason}`);
  }
  const remainingMs = spec.binding.deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new Error("Expired confined grant");
  }
  broker.registerGrant(spec.binding);
  let timeoutMs = remainingMs;
  if (spec.launch.timeoutMs !== undefined) {
    timeoutMs = Math.min(spec.launch.timeoutMs, remainingMs);
  }
  const proc = await backend.spawn({ ...spec.launch, timeoutMs, shouldAttachBroker: true });
  return attachBrokerSession(proc, broker, { binding: spec.binding, timeoutMs });
}

/** Runs a K3 OS-confined workload to completion and returns its exit code, streams, and committed artifact. */
async function runConfinedOs(broker: Broker, spec: ConfinedOsRunSpec): Promise<ConfinedOsRunResult> {
  const session = await startConfinedOs(broker, spec);
  return session.done;
}

export type { ConfinedOsRunResult, ConfinedOsRunSpec, ConfinedOsSession };
export { runConfinedOs, startConfinedOs };
