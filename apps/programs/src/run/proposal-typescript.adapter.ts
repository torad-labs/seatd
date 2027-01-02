import { isPathWithin } from "@seatd/host/confinement.port";
import type { Endpoint, ExtensionPort, ProgramPlan } from "@seatd/program/reactions";
import { COMPILED_MODULE_ROOT } from "@seatd/protocol/compiled-program";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { messageOf } from "@seatd/protocol/thrown-error";
import {
  canonicalWorkspacePath,
  createScratchWorkspace,
  hostHomeDir,
} from "../adapters/host-files/confined-path.adapter.ts";
import type { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import { confinementBackend } from "../composition/platform.ts";
import { BUILD_SOURCE, workflowsSelfArgv } from "./confined.adapter.ts";
import { readBoundedStream } from "./confined-stream.adapter.ts";
import {
  type PrecompiledProposalInput,
  type TsProposalDescriptor,
  unwrapProposalInput,
} from "./proposal-envelope.policy.ts";
import type { Request } from "./reactions.types.ts";
import { digest } from "./values.policy.ts";

const TS_COMPILE_TIMEOUT_MS = 20_000;
const STREAM_DRAIN_MS = 100;
const TRAILING_SLASHES = /\/+$/u;

function collectEndpointDeniedPaths(endpoint: Endpoint | undefined, target: Set<string>): void {
  if (endpoint?.confinement?.provider === "isolate") {
    for (const entry of endpoint.confinement.deniedPaths ?? []) {
      target.add(entry);
    }
  }
}

function collectPortDeniedPaths(root: string | undefined, port: ExtensionPort): readonly string[] {
  const denied = new Set<string>();
  if (root?.startsWith("/")) {
    denied.add(root);
  }
  for (const entry of port.deniedPaths ?? []) {
    denied.add(entry);
  }
  collectEndpointDeniedPaths(port.child.endpoint, denied);
  for (const cap of port.child.caps ?? []) {
    if (cap.kind !== "daemon-stream") {
      collectEndpointDeniedPaths(cap.endpoint, denied);
    }
  }
  return [...denied];
}

function collectPortAllowedReadRoots(port: ExtensionPort, parentPlan?: ProgramPlan): readonly string[] {
  const roots = new Set<string>();
  if (port.child.endpoint !== undefined) {
    roots.add(canonicalWorkspacePath(port.child.endpoint.template.cwd));
  }
  for (const cap of port.child.caps ?? []) {
    if (cap.kind !== "daemon-stream" && cap.endpoint !== undefined) {
      roots.add(canonicalWorkspacePath(cap.endpoint.template.cwd));
    }
  }
  for (const parentCap of parentPlan?.caps ?? []) {
    if (parentCap.id === port.id && parentCap.kind !== "daemon-stream" && parentCap.endpoint !== undefined) {
      roots.add(canonicalWorkspacePath(parentCap.endpoint.template.cwd));
    }
  }
  if (roots.size === 0) {
    roots.add(canonicalWorkspacePath(process.cwd()));
  }
  return [...roots];
}

function assertWithinAllowedRoots(candidatePath: string, allowedRoots: readonly string[]): void {
  if (!allowedRoots.some((root) => isPathWithin(candidatePath, root))) {
    throw new Error(`TypeScript proposal path lies outside port workspace grant: ${candidatePath}`);
  }
}

function resolveTsArgvAndReadRoots(
  descriptor: TsProposalDescriptor,
  allowedRoots: readonly string[],
): { readonly argv: readonly string[]; readonly stdin?: string } {
  const fallbackDir = allowedRoots[0] ?? canonicalWorkspacePath(process.cwd());
  if (descriptor.typescript !== undefined) {
    const cwd = canonicalWorkspacePath(descriptor.cwd ?? fallbackDir);
    assertWithinAllowedRoots(cwd, allowedRoots);
    return {
      argv: [...workflowsSelfArgv(), BUILD_SOURCE, "-", cwd],
      stdin: descriptor.typescript,
    };
  }
  const rawPath = descriptor.proposalPath ?? "";
  let absolutePath = rawPath;
  if (!rawPath.startsWith("/")) {
    const baseDir = descriptor.cwd ?? fallbackDir;
    absolutePath = `${baseDir.replace(TRAILING_SLASHES, "")}/${rawPath}`;
  }
  const canonicalFile = canonicalWorkspacePath(Bun.fileURLToPath(Bun.pathToFileURL(absolutePath)));
  const parentDir = canonicalWorkspacePath(
    descriptor.cwd ?? Bun.fileURLToPath(new URL("./", Bun.pathToFileURL(canonicalFile))),
  );
  assertWithinAllowedRoots(canonicalFile, allowedRoots);
  assertWithinAllowedRoots(parentDir, allowedRoots);
  return {
    argv: [...workflowsSelfArgv(), BUILD_SOURCE, canonicalFile],
  };
}

function sourceRuntimeReadOnlyPaths(): readonly string[] | undefined {
  if (import.meta.path.startsWith(COMPILED_MODULE_ROOT)) {
    return undefined;
  }
  const repoRoot = Bun.fileURLToPath(new URL("../../../../", import.meta.url)).replace(TRAILING_SLASHES, "");
  const tsEntry = Bun.resolveSync("typescript", repoRoot);
  const nmMarker = "/node_modules/";
  const nmIdx = tsEntry.indexOf(nmMarker);
  if (nmIdx > 0) {
    const nmDir = `${tsEntry.slice(0, nmIdx)}/node_modules`;
    if (!nmDir.startsWith(`${repoRoot}/`)) {
      return [repoRoot, nmDir];
    }
  }
  return [repoRoot];
}

function normalizeCompileError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(messageOf(error));
}

async function compileTsDescriptorInSandbox(
  descriptor: TsProposalDescriptor,
  options: {
    readonly root: string | undefined;
    readonly port: ExtensionPort;
    readonly parentPlan?: ProgramPlan;
    readonly signal: AbortSignal;
  },
): Promise<PrecompiledProposalInput> {
  const scratch = createScratchWorkspace("seatd-ts-proposal-");
  try {
    const backend = confinementBackend(options.root);
    const availability = await backend.preflight();
    if (!availability.available) {
      throw new Error(`confinement_unavailable: ${availability.reason}`);
    }
    const allowedRoots = collectPortAllowedReadRoots(options.port, options.parentPlan);
    const { argv, stdin } = resolveTsArgvAndReadRoots(descriptor, allowedRoots);
    const deniedPaths = collectPortDeniedPaths(options.root, options.port);
    const readOnlyPaths = [...new Set([...allowedRoots, ...(sourceRuntimeReadOnlyPaths() ?? [])])];
    const proc = await backend.spawn({
      argv,
      workspace: scratch.path,
      deniedPaths,
      readOnlyPaths,
      homeDir: hostHomeDir(),
      timeoutMs: TS_COMPILE_TIMEOUT_MS,
      ...(stdin !== undefined && { stdin }),
      shouldAttachBroker: false,
    });
    const stop = new AbortController();
    const onAbort = (): void => {
      stop.abort();
      proc.kill();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });
    const stdoutRead = readBoundedStream(proc.stdout, stop.signal);
    const stderrRead = readBoundedStream(proc.stderr, stop.signal);
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const exitCode = await proc.exited;
      drainTimer = setTimeout(() => stop.abort(), STREAM_DRAIN_MS);
      const [stdout, stderr] = await Promise.all([stdoutRead, stderrRead]);
      if (exitCode !== 0) {
        const detail = stderr.text.trim() || stdout.text.trim() || `exit ${exitCode}`;
        throw new Error(`TypeScript proposal build failed: ${detail}`);
      }
      const parsed: JsonValue = JSON.parse(stdout.text);
      if (!isJsonObjectValue(parsed)) {
        throw new Error("TypeScript proposal did not export a program object");
      }
      return {
        compiledCandidate: parsed,
        ...(parsed.batch !== undefined && { batchFromTs: parsed.batch }),
      };
    } finally {
      clearTimeout(drainTimer);
      options.signal.removeEventListener("abort", onAbort);
      stop.abort();
    }
  } catch (error) {
    return { compileError: normalizeCompileError(error) };
  } finally {
    scratch.remove();
  }
}

function extractAttachmentProposalDescriptor(
  broker: Broker,
  request: Request,
): TsProposalDescriptor | undefined {
  try {
    const body: JsonValue = JSON.parse(request.payload);
    if (!(isJsonObjectValue(body) && isJsonObjectValue(body.arguments))) {
      return undefined;
    }
    const args = body.arguments;
    let rawProposal: JsonValue | undefined = args.proposal;
    if (typeof args.artifactId === "string") {
      const producer = request.attachment?.producer;
      if (producer === undefined || producer.length === 0) {
        return undefined;
      }
      const artifact = broker.grants.boundArtifact(request.run, digest([request.run, producer]));
      if (artifact?.kind !== "json") {
        return undefined;
      }
      const record: JsonValue = JSON.parse(artifact.content);
      if (!isJsonObjectValue(record)) {
        return undefined;
      }
      rawProposal = record.proposal;
    }
    const unwrapped = unwrapProposalInput(rawProposal ?? args, {
      rawProposalPath: args.proposalPath,
      rawTypescript: args.typescript,
      rawCwd: args.cwd,
      rawInitial: args.initial,
    });
    return unwrapped.ts;
  } catch (error) {
    if (error instanceof Error) {
      return undefined;
    }
    throw error;
  }
}

async function precompileAttachmentTsProposal(options: {
  readonly root: string | undefined;
  readonly broker: Broker;
  readonly parentPlan: ProgramPlan;
  readonly request: Request;
  readonly signal: AbortSignal;
}): Promise<PrecompiledProposalInput | undefined> {
  const port = options.parentPlan.objective.extension?.ports.find(
    (entry) => entry.id === options.request.attachment?.port,
  );
  if (port === undefined) {
    return undefined;
  }
  const descriptor = extractAttachmentProposalDescriptor(options.broker, options.request);
  if (descriptor === undefined) {
    return undefined;
  }
  return await compileTsDescriptorInSandbox(descriptor, {
    root: options.root,
    port,
    parentPlan: options.parentPlan,
    signal: options.signal,
  });
}

async function precompileSubprogramTsProposal(
  rawProposal: string,
  options: {
    readonly root: string | undefined;
    readonly port: ExtensionPort;
    readonly parentPlan?: ProgramPlan;
    readonly signal: AbortSignal;
  },
): Promise<PrecompiledProposalInput | undefined> {
  let descriptor: TsProposalDescriptor | undefined;
  try {
    descriptor = unwrapProposalInput(rawProposal).ts;
  } catch (error) {
    if (error instanceof Error) {
      return undefined;
    }
    throw error;
  }
  if (descriptor === undefined) {
    return undefined;
  }
  return await compileTsDescriptorInSandbox(descriptor, options);
}

export { precompileAttachmentTsProposal, precompileSubprogramTsProposal };
