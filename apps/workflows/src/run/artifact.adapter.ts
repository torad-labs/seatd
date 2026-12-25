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
/** A program that answers line by line and then says nothing for this long is not waited for: its lines are taken. */
const PAUSE_MS = 1000;
/** The part of a short time that is kept for what follows the program. */
const KEPT_OF = 4;
const LF = 10;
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
  { limit, heard }: { readonly limit: number; heard?(chunk: Uint8Array): void },
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal })) {
    size += chunk.length;
    if (size > limit) {
      throw new Error("activity exceeded result frame limit");
    }
    chunks.push(chunk);
    heard?.(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Bun.concatArrayBuffers(chunks));
}

interface Host {
  readonly root: string;
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly isDiagnosed?: boolean;
  readonly limit?: number;
  /** What it says, as it says it. From then on it may pause, but not for long. */
  heard?(chunk: Uint8Array): void;
}

function environment(): Record<string, string> {
  return Object.fromEntries([
    ["BUN_BE_BUN", "1"],
    ["PATH", process.env.PATH ?? ""],
  ]);
}

/** The program was not run, so nothing it does has happened. */
class NeverRan extends Error {}

async function begin(
  artifact: Artifact,
  request: unknown,
  options: Host,
): Promise<{ readonly child: Bun.Subprocess<Blob, "pipe", "pipe">; readonly remaining: number }> {
  try {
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
    return { child, remaining };
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    throw new NeverRan(error.message, { cause: error });
  }
}

/** One pinned program, given one JSON request in a process group of its own, and all it answers. */
async function answerOf(artifact: Artifact, request: unknown, options: Host): Promise<string> {
  const { child, remaining } = await begin(artifact, request, options);
  // The leader can exit before its helpers release their copies of the pipes.
  // Bound the reads independently, and signal only the group we launched.
  const reads = new AbortController();
  const abort = (): void => reads.abort(new Error("workflow host interrupted"));
  options.signal.addEventListener("abort", abort, { once: true });
  let timer = setTimeout(abort, Math.min(remaining, MAX_DELAY_MS));
  // What a program says must still be committed before the deadline, so time is kept for that however long it speaks.
  const last = options.deadline - Math.min(remaining / KEPT_OF, PAUSE_MS);
  const heard = (chunk: Uint8Array): void => {
    if (options.heard !== undefined) {
      options.heard(chunk);
      clearTimeout(timer);
      timer = setTimeout(abort, Math.max(0, Math.min(last - Date.now(), PAUSE_MS)));
    }
  };
  try {
    const stopped = Promise.withResolvers<never>();
    reads.signal.addEventListener("abort", () => stopped.reject(reads.signal.reason), { once: true });
    const [code, answer, stderr] = await Promise.race([
      Promise.all([
        child.exited,
        bounded(child.stdout, reads.signal, { limit: options.limit ?? MAX_FRAME_BYTES, heard }),
        bounded(child.stderr, reads.signal, { limit: MAX_FRAME_BYTES }),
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
    return answer;
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", abort);
    abort();
    stopHost(child);
    await child.exited;
  }
}

/** The whole lines a program wrote, and what went wrong after them, if anything did. */
interface Lines {
  readonly lines: readonly string[];
  readonly failure?: Error;
}

function linesOf(bytes: Uint8Array): string[] {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytes.lastIndexOf(LF) + 1));
  return text.split("\n").slice(0, -1);
}

/** For a program that answers line by line. What it said before it failed, hung or said too much still stands. */
async function hostLines(artifact: Artifact, request: unknown, options: Host): Promise<Lines> {
  const chunks: Uint8Array[] = [];
  try {
    await answerOf(artifact, request, {
      ...options,
      heard: (chunk: Uint8Array): void => {
        chunks.push(chunk);
      },
    });
  } catch (error) {
    if (!(error instanceof Error) || options.signal.aborted) {
      throw error;
    }
    return { lines: linesOf(new Uint8Array(Bun.concatArrayBuffers(chunks))), failure: error };
  }
  return { lines: linesOf(new Uint8Array(Bun.concatArrayBuffers(chunks))) };
}

async function invoke(node: CallNode, invocation: Invocation, options: Host): Promise<CallResult> {
  const answer = await answerOf(node.artifact, invocation, {
    ...options,
    isDiagnosed: node.diagnostic === "stderr",
  });
  return resultOf(node, JSON.parse(answer));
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
function hostLinesOnce(artifact: Artifact, request: unknown, timeout: number): Lines {
  using directory = replayDirectory();
  const child = Bun.spawnSync([process.execPath, "--no-install", materializeOnce(directory.path, artifact)], {
    env: environment(),
    stdin: new TextEncoder().encode(JSON.stringify(request)),
    stdout: "pipe",
    stderr: "pipe",
    timeout,
  });
  const lines = linesOf(child.stdout);
  if (!child.success) {
    return { lines, failure: new Error(failureReason(child.exitCode, "")) };
  }
  return { lines };
}

export type { Lines };
export { hostLines, hostLinesOnce, invoke, NeverRan };
