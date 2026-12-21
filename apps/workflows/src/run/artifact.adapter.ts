import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import type { CallNode, CallResult, Invocation } from "@seatd/workflow/plan";
import { materialize } from "../adapters/host-files/workflow-files.adapter.ts";
import { stopHost } from "../composition/platform.ts";
import { checkResult } from "./values.policy.ts";

const MAX_DELAY_MS = 2_147_483_647;

async function bounded(stream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal })) {
    size += chunk.length;
    if (size > MAX_FRAME_BYTES) {
      throw new Error("activity exceeded result frame limit");
    }
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Bun.concatArrayBuffers(chunks));
}

async function invoke(
  node: CallNode,
  invocation: Invocation,
  options: {
    root: string;
    deadline: number;
    signal: AbortSignal;
  },
): Promise<CallResult> {
  const path = await materialize(options.root, node.artifact);
  const remaining = options.deadline - Date.now();
  if (remaining <= 0 || options.signal.aborted) {
    throw new Error("invocation expired");
  }
  const child = Bun.spawn([process.execPath, "--no-install", path], {
    env: Object.fromEntries([
      ["BUN_BE_BUN", "1"],
      ["PATH", process.env.PATH ?? ""],
    ]),
    detached: true,
    stdin: new Blob([JSON.stringify(invocation)]),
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
    const [code, answer] = await Promise.race([
      Promise.all([child.exited, bounded(child.stdout, reads.signal), bounded(child.stderr, reads.signal)]),
      stopped.promise,
    ]);
    if (code !== 0 || options.signal.aborted || Date.now() > options.deadline) {
      throw new Error(`invocation failed: ${code}`);
    }
    const result: CallResult = JSON.parse(answer);
    checkResult(node, result);
    return result;
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", abort);
    abort();
    stopHost(child);
    await child.exited;
  }
}

export { invoke };
