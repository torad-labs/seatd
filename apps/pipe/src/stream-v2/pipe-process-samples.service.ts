import type { ProcessFact, ProcessFacts, ProcessUse } from "@seatd/host/process-facts.port";
import { descendantsOf } from "@seatd/host/process-tree";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { MeasuredUse } from "../processes/measured-use.service.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";

interface Samples {
  readonly journal: PipeJournal;
  readonly timer: PipeTimer;
  readonly processes?: ProcessFacts | undefined;
  readonly generation: number;
}

const INTERVAL_MS = 250;
const SAMPLE_BUDGET = 512;
/** What a process uses is looked at once a second (measured-use.service.ts), so by one sample in this many. */
const SAMPLES_PER_USE = 4;
interface Tracked {
  readonly fact: ProcessFact;
  readonly use: MeasuredUse;
}
interface Watched {
  readonly tracked: Map<number, Tracked>;
  readonly root: number;
  readonly run: Samples;
  readonly use: MeasuredUse;
  samples: number;
}
/** A process is recorded when it is first seen and when it is gone. What it used in between goes on its end. */
function observeOne(processes: ProcessFacts, id: number, watched: Watched): void {
  const {
    root: pid,
    tracked,
    run: { journal, generation: child, timer },
  } = watched;
  if (id === pid || tracked.has(id)) {
    return;
  }
  const current = processes.fact(id);
  if (current.kind !== "known") {
    return;
  }
  const use = new MeasuredUse(processes);
  use.look(id);
  const check = processes.identity(id);
  if (
    check.kind !== "known" ||
    check.value.start !== current.value.start ||
    check.value.parent !== current.value.parent
  ) {
    return;
  }
  const { command, parent } = current.value;
  tracked.set(id, { fact: current.value, use });
  journal.append(
    { kind: "process", event: "started", pid: id, parentPid: parent, command, coverage: "sampled" },
    { child, at: timer.now() },
  );
}
function retireGone(facts: ProcessFacts, tracked: Map<number, Tracked>, run: Samples): void {
  const { journal, generation: child, timer } = run;
  for (const [id, { fact: prior, use: measured }] of tracked) {
    const now = facts.identity(id);
    if (now.kind === "absent" || (now.kind === "known" && now.value.start !== prior.start)) {
      tracked.delete(id);
      const use = measured.last;
      journal.append(
        {
          kind: "process",
          event: "exited",
          pid: id,
          parentPid: prior.parent,
          command: prior.command,
          coverage: "sampled",
          ...(use !== undefined && { use }),
          code: null,
          signal: null,
        },
        { child, at: timer.now() },
      );
    }
  }
}
/** Looks at what each process still there uses, one that has left the tree since it was recorded too. */
function measure({ root, tracked, use }: Watched): void {
  use.look(root);
  for (const [id, one] of tracked) {
    one.use.look(id);
  }
}
// For a launcher the host tells nothing. Revalidate pid lifetimes before
// publishing a sample and never infer an exit just from reparenting.
function sampleProcesses(run: Samples, pid: number): () => ProcessUse | undefined {
  const { timer, processes } = run;
  const start = processes?.identity(pid);
  if (processes === undefined || start?.kind !== "known") {
    return () => undefined;
  }
  let cancel: (() => void) | undefined;
  const watched: Watched = {
    root: pid,
    run,
    tracked: new Map(),
    use: new MeasuredUse(processes),
    samples: 0,
  };
  const { tracked } = watched;
  const sample = (): void => {
    retireGone(processes, tracked, run);
    const read = descendantsOf(processes, { root: pid, budget: { processes: SAMPLE_BUDGET } });
    const root = processes.identity(pid);
    if (root.kind !== "known" || root.value.start !== start.value.start) {
      return;
    }
    if (watched.samples % SAMPLES_PER_USE === 0) {
      measure(watched);
    }
    watched.samples += 1;
    if (read.kind === "known") {
      for (const id of read.value) {
        observeOne(processes, id, watched);
      }
    }
    cancel = timer.after(INTERVAL_MS, sample);
  };
  cancel = timer.after(INTERVAL_MS, sample);
  return () => {
    cancel?.();
    retireGone(processes, tracked, run);
    return watched.use.last;
  };
}

export { sampleProcesses };
