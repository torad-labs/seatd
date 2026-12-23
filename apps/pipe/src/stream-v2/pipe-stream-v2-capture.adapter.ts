import type { ProcessEvents } from "@seatd/host/process-events.port";
import { PipeLineFramer } from "@seatd/protocol/pipe-line-framer";
import type { PipeOutputFrameBody, PipeStreamV2Descriptor } from "@seatd/protocol/pipe-stream-v2.types";
import type { ChildSubscriber, OutputCut } from "../pipe/pipe-child-capture.adapter.ts";
import type { ChildExit, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { observeProcesses } from "../processes/observe-processes.service.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";

interface StreamV2CaptureRun {
  readonly journal: PipeJournal;
  readonly signals: PipeRunDeps["signals"];
  readonly timer: PipeTimer;
  readonly quietFlushMs: number;
  readonly parentPid: number | null;
  readonly processes?: PipeRunDeps["processes"];
  readonly processEvents?: Promise<ProcessEvents | undefined> | undefined;
}

/** Records the same child and raw output the launcher forwards. Each descriptor frames and settles independently. */
function recordStreamChild(
  run: StreamV2CaptureRun,
  child: number,
  program: { readonly pid: number; readonly command: string; readonly cwd: string },
): ChildSubscriber {
  const { journal, timer, parentPid, quietFlushMs } = run;
  const meta = (): { child: number; at: number } => ({ child, at: timer.now() });
  const root = {
    pid: program.pid,
    parentPid,
    command: program.command,
    cwd: program.cwd,
    coverage: "partial",
  } as const;
  const stop = observeProcesses({ ...run, generation: child }, program.pid);
  const open = (descriptor: PipeStreamV2Descriptor): PipeLineFramer => {
    journal.descriptorOpened();
    return new PipeLineFramer({
      descriptor,
      timer,
      quietFlushMs,
      onFrame(body: PipeOutputFrameBody): void {
        journal.append(body, meta());
      },
    });
  };
  const framers = { stdout: open("stdout"), stderr: open("stderr") };
  journal.append({ kind: "process", event: "started", ...root }, meta());
  return {
    output(stream: PipeStreamV2Descriptor, bytes: Uint8Array): void {
      framers[stream].push(bytes);
    },
    endOutput(stream: PipeStreamV2Descriptor, reason?: OutputCut): void {
      framers[stream].close();
      if (reason !== undefined) {
        journal.append({ kind: "gap", reason, stream, detail: `capture of ${stream} was cut` }, meta());
      }
      journal.descriptorSettled();
    },
    incompleteInput(detail?: string): void {
      journal.append(
        {
          kind: "gap",
          reason: "stream-incomplete",
          stream: "stdin",
          ...(detail !== undefined && { detail }),
        },
        meta(),
      );
    },
    died(): void {
      for (const framer of Object.values(framers)) {
        framer.flush();
      }
    },
    async exited({ code, signal }: ChildExit): Promise<void> {
      // The program's end comes after all that is told of what it started.
      const use = await stop();
      journal.append(
        {
          kind: "process",
          event: "exited",
          ...root,
          ...(use !== undefined && { use }),
          code: code ?? null,
          signal: signal ?? null,
        },
        meta(),
      );
    },
  };
}

export type { StreamV2CaptureRun };
export { recordStreamChild };
