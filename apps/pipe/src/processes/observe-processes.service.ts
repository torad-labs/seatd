import type { ProcessEvents } from "@seatd/host/process-events.port";
import type { ProcessFacts, ProcessUse } from "@seatd/host/process-facts.port";
import type { PipeProcessFrameBody } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import type { PipeJournal } from "../stream-v2/pipe-journal.port.ts";
import { sampleProcesses } from "../stream-v2/pipe-process-samples.service.ts";
import { ProcessRecorder } from "./process-recorder.service.ts";

type Opening = Promise<ProcessEvents | undefined> | undefined;

interface Observed {
  readonly journal: PipeJournal;
  readonly timer: PipeTimer;
  readonly generation: number;
  readonly signals: ReadonlyMap<string, number>;
  readonly processes?: ProcessFacts | undefined;
  /** The host's events, once it is known whether there are any; none where nobody asked for them. */
  readonly processEvents?: Opening;
}

/** Ends the observation and gives what the program itself used, when that could be read. */
type End = () => Promise<ProcessUse | undefined>;

function sampled(run: Observed, pid: number): End {
  const end = sampleProcesses(run, pid);
  return () => Promise.resolve(end());
}

/** Records what runs below `pid` from now on: as the host tells it, or else as it is found by looking. */
function observeProcesses(run: Observed, pid: number): End {
  const { processEvents, timer } = run;
  if (processEvents === undefined) {
    return sampled(run, pid);
  }
  const begin = async (): Promise<End> => {
    const events = await processEvents;
    if (events === undefined) {
      return sampled(run, pid);
    }
    const recorder = new ProcessRecorder(events, pid, {
      timer,
      signals: run.signals,
      processes: run.processes,
      record: (frame: PipeProcessFrameBody, at: number): void => {
        run.journal.append(frame, { child: run.generation, at });
      },
    });
    return () => recorder.end();
  };
  const begun = begin();
  return async () => {
    const end = await begun;
    return await end();
  };
}

/** Lets go of events that no stream took over, so that they do not go on for a launch that records nothing. */
async function releaseEvents(opening: Opening): Promise<void> {
  const events = await opening;
  events?.close();
}

export { observeProcesses, releaseEvents };
