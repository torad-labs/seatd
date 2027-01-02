import type { ProcessEvents } from "@seatd/host/process-events.port";
import { PipeLineFramer } from "@seatd/protocol/pipe-line-framer";
import type {
  PipeOutputFrameBody,
  PipeProcessTerminal,
  PipeProcessWindow,
  PipeStreamV2Descriptor,
} from "@seatd/protocol/pipe-stream.types";
import type { ChildSubscriber, OutputCut } from "../pipe/pipe-child-capture.adapter.ts";
import type { ChildExit, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { signalExitOf } from "../pipe/pipe-signals.policy.ts";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { observeProcesses } from "../processes/observe-processes.service.ts";
import type { AdapterReader } from "./pipe-adapter-reader.service.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";

const CARRIAGE_RETURN = 0x0d;

interface StreamV2CaptureRun {
  readonly journal: PipeJournal;
  readonly signals: PipeRunDeps["signals"];
  readonly timer: PipeTimer;
  readonly quietFlushMs: number;
  readonly parentPid: number | null;
  /** The adapter that reads each program, where that is all it does. It hears of one what is recorded here. */
  readonly reader?: AdapterReader | undefined;
  readonly processes?: PipeRunDeps["processes"];
  readonly processEvents?: Promise<ProcessEvents | undefined> | undefined;
}

function framerOf(
  { journal, timer, quietFlushMs }: StreamV2CaptureRun,
  descriptor: PipeStreamV2Descriptor,
  onFrame: (body: PipeOutputFrameBody) => void,
): PipeLineFramer {
  journal.descriptorOpened();
  return new PipeLineFramer({ descriptor, timer, quietFlushMs, onFrame });
}

/** Records the same child and raw output the launcher forwards. Each descriptor frames and settles independently. */
function recordStreamChild(
  run: StreamV2CaptureRun,
  child: number,
  program: {
    readonly pid: number;
    readonly command: string;
    readonly cwd: string;
    /** The terminal the launcher holds for this program, which its frames then say. */
    readonly terminal?: PipeProcessTerminal | undefined;
    /** How the launcher shows this program's windows, which its frames then say. */
    readonly window?: PipeProcessWindow | undefined;
  },
): ChildSubscriber {
  const { journal, timer, parentPid } = run;
  const meta = (): { child: number; at: number } => ({ child, at: timer.now() });
  const root = {
    pid: program.pid,
    parentPid,
    command: program.command,
    cwd: program.cwd,
    coverage: "partial",
    ...(program.terminal !== undefined && { terminal: program.terminal }),
    ...(program.window !== undefined && { window: program.window }),
  } as const;
  const stop = observeProcesses({ ...run, generation: child }, program.pid);
  const record = (body: PipeOutputFrameBody): void => {
    journal.append(body, meta());
  };
  const framers = { stdout: framerOf(run, "stdout", record), stderr: framerOf(run, "stderr", record) };
  const started = meta();
  journal.append({ kind: "process", event: "started", ...root }, started);
  const reading = run.reader?.observe(child, { pid: program.pid, at: started.at });
  return {
    output(stream: PipeStreamV2Descriptor, bytes: Uint8Array): void {
      framers[stream].push(bytes);
      // The adapter takes a line at a return too. The journal must have it before the facts the adapter finds there.
      if (reading !== undefined && bytes.includes(CARRIAGE_RETURN)) {
        framers[stream].flush();
      }
      reading?.output(stream, bytes);
    },
    endOutput(stream: PipeStreamV2Descriptor, reason?: OutputCut): void {
      framers[stream].close();
      if (reason !== undefined) {
        journal.append({ kind: "gap", reason, stream, detail: `capture of ${stream} was cut` }, meta());
      }
      journal.descriptorSettled();
      reading?.endOutput(stream, reason);
    },
    incompleteInput(detail?: string): void {
      const gap = { kind: "gap", reason: "stream-incomplete", stream: "stdin" } as const;
      journal.append({ ...gap, ...(detail !== undefined && { detail }) }, meta());
    },
    died(): void {
      for (const framer of Object.values(framers)) {
        framer.flush();
      }
    },
    async exited({ code, signal }: ChildExit): Promise<void> {
      // The program's end comes after all that is told of what it started.
      const use = await stop();
      const ended = meta();
      journal.append(
        {
          kind: "process",
          event: "exited",
          ...root,
          ...(use !== undefined && { use }),
          code: code ?? null,
          signal: signal ?? null,
        },
        ended,
      );
      reading?.exited(ended.at, code ?? signalExitOf(run.signals, signal));
    },
  };
}

export type { StreamV2CaptureRun };
export { recordStreamChild };
