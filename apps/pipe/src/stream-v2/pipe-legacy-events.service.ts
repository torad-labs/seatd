import type { PipeEventBody } from "@seatd/protocol/pipe-events";
import { DEFAULT_QUIET_FLUSH_MS, PipeLineFramer } from "@seatd/protocol/pipe-line-framer";
import type { PipeOutputFrameBody } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeChild } from "../pipe/pipe-run.types.ts";
import { observeProcesses } from "../processes/observe-processes.service.ts";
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
  /** Once every program that ended is recorded as ended, with all it started. */
  settled(): Promise<void>;
}
/** The ends still being recorded, and the first that failed. One recorded is let go of at once. */
class Endings {
  readonly #open = new Set<Promise<void>>();
  readonly #failures: unknown[] = [];

  add(end: Promise<void>): void {
    const settled = end
      .catch((error: unknown) => {
        this.#failures.push(error);
      })
      .finally(() => {
        this.#open.delete(settled);
      });
    this.#open.add(settled);
  }

  async settled(): Promise<void> {
    await Promise.all(this.#open);
    if (this.#failures.length > 0) {
      throw this.#failures[0];
    }
  }
}

// Mirror the same byte reads without changing v1's chunks, sequence or lifetime.
function mirrorLegacy(stream: PipeStreamV2Session): LegacyMirror {
  const { actions } = stream;
  const children = new Map<number, ReturnType<typeof start>>();
  const ending = new Endings();
  return {
    source: actions.source,
    attach(generation: number, program: Parameters<typeof start>[1]): () => void {
      children.set(generation, start(generation, program, { stream, children, ending }));
      return (): void => actions.ready(generation);
    },
    event(body: PipeEventBody): void {
      if (body.kind !== "closed") {
        children.get(body.child)?.(body);
      }
    },
    async settled(): Promise<void> {
      await ending.settled();
    },
  };
}

function start(
  generation: number,
  program: LegacyProgram,
  context: {
    stream: PipeStreamV2Session;
    children: Map<number, (event: PipeEventBody) => void>;
    ending: Endings;
  },
): (event: PipeEventBody) => void {
  const {
    stream: { journal, actions },
    children,
    ending,
  } = context;
  const { child, command, cwd } = program;
  const { timer, processes, processEvents, signals = new Map() } = actions.options;
  const meta = (): { child: number; at: number } => ({ child: generation, at: timer.now() });
  const root = {
    pid: child.pid,
    parentPid: actions.options.parentPid ?? null,
    command,
    cwd,
    coverage: "partial",
  } as const;
  journal.append({ kind: "process", event: "started", ...root }, meta());
  const stop = observeProcesses({ journal, timer, processes, processEvents, signals, generation }, child.pid);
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
  const recordEnd = async (how: { code: number | null; signal: string | null }): Promise<void> => {
    const use = await stop();
    journal.append(
      { kind: "process", event: "exited", ...root, ...how, ...(use !== undefined && { use }) },
      meta(),
    );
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
      const { code, signal } = event;
      ending.add(recordEnd({ code, signal }));
      actions.detachChild(generation);
      children.delete(generation);
    }
  };
}

export { mirrorLegacy };
