import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import type { Artifact, CallNode, CallResult, Invocation } from "@seatd/workflow/plan";
import { validOutput } from "@seatd/workflow/verify";
import {
  materialize,
  materializeOnce,
  replayDirectory,
} from "../adapters/host-files/workflow-files.adapter.ts";
import { stopHost } from "../composition/platform.ts";
import { checkResult } from "./values.policy.ts";

const MAX_DELAY_MS = 2_147_483_647;
const DIAGNOSTIC_LIMIT = 1024;
const SENSITIVE = /password|secret|token|authorization|bearer|credential|api[_-]?key|private key/iu;
const SPACE = /\s+/gu;

/** Failure reasons are durable case data. Never copy an arbitrary program's stderr by default. */
function failureReason(code: number, stderr: string): string {
  const reason = `invocation failed: ${code}`;
  const text = stderr.trim();
  if (text.length === 0) {
    return reason;
  }
  if (SENSITIVE.test(text)) {
    return `${reason} (sensitive diagnostic withheld)`;
  }
  return `${reason}: ${text.slice(0, DIAGNOSTIC_LIMIT).replace(SPACE, " ")}`;
}

async function bounded(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  limit: number,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal })) {
    size += chunk.length;
    if (size > limit) {
      throw new Error("activity exceeded result frame limit");
    }
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Bun.concatArrayBuffers(chunks));
}

interface Host {
  readonly root: string;
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly isDiagnosed?: boolean;
  readonly limit?: number;
}

function environment(): Record<string, string> {
  return Object.fromEntries([
    ["BUN_BE_BUN", "1"],
    ["PATH", process.env.PATH ?? ""],
  ]);
}

/** One pinned program, given one JSON request in a process group of its own, for one JSON answer. */
async function host(artifact: Artifact, request: unknown, options: Host): Promise<unknown> {
  const path = await materialize(options.root, artifact);
  const remaining = options.deadline - Date.now();
  if (remaining <= 0 || options.signal.aborted) {
    throw new Error("invocation expired");
  }
  const child = Bun.spawn([process.execPath, "--no-install", path], {
    env: environment(),
    detached: true,
    stdin: new Blob([JSON.stringify(request)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  // The leader can exit before its helpers release their copies of the pipes.
  // Bound the reads independently, and signal only the group we launched.
  const reads = new AbortController();
  const abort = (): void => reads.abort(new Error("workflow host interrupted"));
  options.signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, Math.min(remaining, MAX_DELAY_MS));
  try {
    const stopped = Promise.withResolvers<never>();
    reads.signal.addEventListener("abort", () => stopped.reject(reads.signal.reason), { once: true });
    const [code, answer, stderr] = await Promise.race([
      Promise.all([
        child.exited,
        bounded(child.stdout, reads.signal, options.limit ?? MAX_FRAME_BYTES),
        bounded(child.stderr, reads.signal, MAX_FRAME_BYTES),
      ]),
      stopped.promise,
    ]);
    if (code !== 0 || options.signal.aborted || Date.now() > options.deadline) {
      let diagnostic = "";
      if (code !== 0 && options.isDiagnosed === true) {
        diagnostic = stderr;
      }
      throw new Error(failureReason(code, diagnostic));
    }
    return JSON.parse(answer);
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", abort);
    abort();
    stopHost(child);
    await child.exited;
  }
}

async function invoke(node: CallNode, invocation: Invocation, options: Host): Promise<CallResult> {
  const answer = await host(node.artifact, invocation, {
    ...options,
    isDiagnosed: node.diagnostic === "stderr",
  });
  return resultOf(node, answer);
}

function resultOf(node: CallNode, answer: unknown): CallResult {
  if (
    answer === null ||
    typeof answer !== "object" ||
    !("outcome" in answer && typeof answer.outcome === "string") ||
    !("output" in answer && validOutput(node.result, answer.output))
  ) {
    throw new Error("missing or invalid workflow result field");
  }
  const result = { outcome: answer.outcome, output: answer.output };
  checkResult(node, result);
  return result;
}

/** The same program for a simulation, which runs no coordinator and waits for nothing else. */
function hostOnce(artifact: Artifact, request: unknown, timeout: number): unknown {
  using directory = replayDirectory();
  const child = Bun.spawnSync([process.execPath, "--no-install", materializeOnce(directory.path, artifact)], {
    env: environment(),
    stdin: new TextEncoder().encode(JSON.stringify(request)),
    stdout: "pipe",
    stderr: "pipe",
    timeout,
  });
  if (!child.success) {
    throw new Error(failureReason(child.exitCode, ""));
  }
  return JSON.parse(child.stdout.toString());
}

export { host, hostOnce, invoke };
