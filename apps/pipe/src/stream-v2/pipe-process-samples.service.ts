import type { ProcessFact, ProcessFacts, ProcessUse } from "@seatd/host/process-facts.port";
import { descendantsOf } from "@seatd/host/process-tree";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";

interface Samples {
  readonly journal: PipeJournal;
  readonly timer: PipeTimer;
  readonly processes?: ProcessFacts | undefined;
  readonly generation: number;
}

const INTERVAL_MS = 250;
const SAMPLE_BUDGET = 512;
interface Snapshot {
  tracked: Map<number, ProcessFact>;
  use: ProcessUse | undefined;
  root: number;
  run: Samples;
}
function observeOne(processes: ProcessFacts, id: number, snapshot: Snapshot): void {
  const {
    root: pid,
    tracked,
    run: { journal, generation: child, timer },
  } = snapshot;
  const current = processes.fact(id);
  if (current.kind !== "known") {
    return;
  }
  const measured = processes.use(id);
  const check = processes.identity(id);
  if (
    check.kind !== "known" ||
    check.value.start !== current.value.start ||
    check.value.parent !== current.value.parent
  ) {
    return;
  }
  if (id === pid) {
    if (measured.kind === "known") {
      snapshot.use = measured.value;
    }
    return;
  }
  const { command, parent } = current.value;
  let event: "snapshot" | "started" = "started";
  if (tracked.has(id)) {
    event = "snapshot";
  }
  tracked.set(id, current.value);
  journal.append(
    {
      kind: "process",
      event,
      pid: id,
      parentPid: parent,
      command,
      coverage: "sampled",
      ...(measured.kind === "known" && { use: measured.value }),
    },
    { child, at: timer.now() },
  );
}
function retireGone(facts: ProcessFacts, tracked: Map<number, ProcessFact>, run: Samples): void {
  const { journal, generation: child, timer } = run;
  for (const [id, prior] of tracked) {
    const now = facts.identity(id);
    if (now.kind === "absent" || (now.kind === "known" && now.value.start !== prior.start)) {
      tracked.delete(id);
      journal.append(
        {
          kind: "process",
          event: "exited",
          pid: id,
          parentPid: prior.parent,
          command: prior.command,
          coverage: "sampled",
          code: null,
          signal: null,
        },
        { child, at: timer.now() },
      );
    }
  }
}
// No platform promises a complete fork/exit feed. Revalidate pid lifetimes
// before publishing a sample and never infer an exit just from reparenting.
function observeProcesses(run: Samples, pid: number): () => ProcessUse | undefined {
  const { timer, processes } = run;
  const start = processes?.identity(pid);
  if (processes === undefined || start?.kind !== "known") {
    return () => undefined;
  }
  const tracked = new Map<number, ProcessFact>();
  let cancel: (() => void) | undefined;
  const snapshot: Snapshot = { root: pid, run, tracked, use: undefined };
  const sample = (): void => {
    retireGone(processes, tracked, run);
    const read = descendantsOf(processes, { root: pid, budget: { processes: SAMPLE_BUDGET } });
    const root = processes.identity(pid);
    if (root.kind !== "known" || root.value.start !== start.value.start) {
      return;
    }
    if (read.kind === "known") {
      for (const id of read.value) {
        observeOne(processes, id, snapshot);
      }
    }
    cancel = timer.after(INTERVAL_MS, sample);
  };
  cancel = timer.after(INTERVAL_MS, sample);
  return () => {
    cancel?.();
    retireGone(processes, tracked, run);
    return snapshot.use;
  };
}

export { observeProcesses };
