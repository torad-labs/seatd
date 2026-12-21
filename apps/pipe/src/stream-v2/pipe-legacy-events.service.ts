import type { PipeEventBody } from "@seatd/protocol/pipe-events";
import { DEFAULT_QUIET_FLUSH_MS, PipeLineFramer } from "@seatd/protocol/pipe-line-framer";
import type { PipeOutputFrameBody } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeChild } from "../pipe/pipe-run.types.ts";
import { observeProcesses } from "./pipe-process-samples.service.ts";
import type { PipeStreamV2Session } from "./pipe-stream-v2.service.ts";

interface LegacyProgram {
  command: string;
  cwd: string;
  child: PipeChild;
  isCandidate: boolean;
}
interface LegacyMirror {
  source: string;
  attach(generation: number, program: LegacyProgram): () => void;
  event(body: PipeEventBody): void;
}
// Mirror the same byte reads without changing v1's chunks, sequence or lifetime.
function mirrorLegacy(stream: PipeStreamV2Session): LegacyMirror {
  const { actions } = stream;
  const children = new Map<number, ReturnType<typeof start>>();
  return {
    source: actions.source,
    attach(generation: number, program: Parameters<typeof start>[1]): () => void {
      children.set(generation, start(generation, program, { stream, children }));
      return (): void => actions.ready(generation);
    },
    event(body: PipeEventBody): void {
      if (body.kind !== "closed") {
        children.get(body.child)?.(body);
      }
    },
  };
}

function start(
  generation: number,
  program: LegacyProgram,
  context: { stream: PipeStreamV2Session; children: Map<number, (event: PipeEventBody) => void> },
): (event: PipeEventBody) => void {
  const {
    stream: { journal, actions },
    children,
  } = context;
  const { child, command, cwd } = program;
  const { timer, processes } = actions.options;
  const meta = (): { child: number; at: number } => ({ child: generation, at: timer.now() });
  const root = {
    pid: child.pid,
    parentPid: actions.options.parentPid ?? null,
    command,
    cwd,
    coverage: "partial",
  } as const;
  journal.append({ kind: "process", event: "started", ...root }, meta());
  const stop = observeProcesses({ journal, timer, processes, generation }, child.pid);
  actions.attachChild({ generation, signal: child.signal }, program.isCandidate);
  const open = (descriptor: "stdout" | "stderr"): PipeLineFramer => {
    journal.descriptorOpened();
    return new PipeLineFramer({
      descriptor,
      timer,
      quietFlushMs: DEFAULT_QUIET_FLUSH_MS,
      onFrame(body: PipeOutputFrameBody): void {
        journal.append(body, meta());
      },
    });
  };
  const framers = { stdout: open("stdout"), stderr: open("stderr") };
  return (event: PipeEventBody): void => {
    if (event.kind === "data" && event.stream !== "stdin") {
      framers[event.stream].push(Uint8Array.fromBase64(event.base64));
    } else if (event.kind === "incomplete") {
      journal.append({ kind: "gap", reason: "stream-incomplete", stream: event.stream }, meta());
    } else if (event.kind === "exited") {
      for (const framer of Object.values(framers)) {
        framer.close();
        journal.descriptorSettled();
      }
      const use = stop();
      journal.append(
        {
          kind: "process",
          event: "exited",
          ...root,
          code: event.code,
          signal: event.signal,
          ...(use !== undefined && { use }),
        },
        meta(),
      );
      actions.detachChild(generation);
      children.delete(generation);
    }
  };
}

export { mirrorLegacy };
