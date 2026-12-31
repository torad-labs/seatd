import { Alarm } from "./alarm.service.ts";
import { nextEvidence } from "./evidence.policy.ts";
import type { CommitOptions, Cut, Journal } from "./reactions.policy.ts";

interface Pending extends Journal {
  unfinished(): string[];
}

function earliestDeadline(cut: Cut): number {
  let earliest = cut.deadline;
  if (cut.timer?.status === "pending" && cut.phase === "waiting" && cut.timer.deadline < earliest) {
    earliest = cut.timer.deadline;
  }
  for (const record of Object.values(cut.awakeables ?? {})) {
    if (
      record.status === "pending" &&
      (!record.submission || cut.phase === "waiting") &&
      record.deadline < earliest
    ) {
      earliest = record.deadline;
    }
  }
  return earliest;
}

/** Advance committed local work only. Never claim an operation without its recipient. */
function ready(cut: Cut, at: number): CommitOptions["input"] | undefined {
  if (cut.phase === "answered" || cut.phase === "pending") {
    return { kind: "reduce" };
  }
  if (cut.phase === "closed") {
    return;
  }
  if (
    cut.phase === "waiting" &&
    ((cut.timer?.status === "pending" && at >= cut.timer.deadline) ||
      Object.values(cut.awakeables ?? {}).some((entry) => entry.status === "pending" && at >= entry.deadline))
  ) {
    return { kind: "expire" };
  }
  if (at >= cut.deadline) {
    if (cut.phase === "sent") {
      return { kind: "unknown" };
    }
    return { kind: "expire" };
  }
  if (cut.phase === "waiting" && cut.frontier && nextEvidence(cut.frontier)) {
    return { kind: "reduce" };
  }
}

function resume(journal: Journal, run: string): { readonly due?: number; readonly hasWorkToSend: boolean } {
  let committed = false;
  for (;;) {
    const { cut, revision } = journal.read(run);
    const at = Date.now();
    const input = ready(cut, at);
    if (input) {
      journal.commit(run, revision, { input, at });
      committed = true;
    } else if (cut.phase === "closed") {
      return { hasWorkToSend: committed };
    } else {
      return {
        due: earliestDeadline(cut),
        hasWorkToSend: committed && (cut.phase === "committed" || cut.phase === "sent"),
      };
    }
  }
}

const MAX_DELAY = 2_147_483_647;
function programWakes(
  journal: Pending,
  failed: (error: unknown) => void,
  { resources, onReady }: { resources: DisposableStack; onReady?(run: string): void },
): (run: string) => void {
  const alarm = new Alarm(() => {
    try {
      restore(true);
    } catch (error) {
      failed(error);
    }
  });
  function changed(run: string, fromAlarm = false): void {
    const { due, hasWorkToSend } = resume(journal, run);
    if (due !== undefined && due !== Number.MAX_SAFE_INTEGER) {
      alarm.within(Math.min(MAX_DELAY, Math.max(0, due - Date.now())));
    }
    if (fromAlarm && hasWorkToSend) {
      onReady?.(run);
    }
  }
  function restore(fromAlarm = false): void {
    for (const run of journal.unfinished()) {
      if (!(run.startsWith("batch:") || run.startsWith("child:"))) {
        try {
          changed(run, fromAlarm);
        } catch (error) {
          failed(new Error(`Cannot resume program ${run}: ${String(error)}`));
        }
      }
    }
  }
  resources.defer(() => alarm.stop());
  restore(false);
  return (run: string): void => changed(run, false);
}

export { programWakes };
