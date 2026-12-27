import { describeError } from "./acp-error.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { askOwnQuestion } from "./acp-own-question.service.ts";
import { warnPerson } from "./acp-person-notice.service.ts";
import { interruptAgyTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { AgyWork } from "./agy-connection.types.ts";

/** Changes can depend on each other (a relative folder or the next model's effort). Keep them ordered. */
interface Change {
  readonly label: string;
  apply(): void;
  cancel(): void;
}

interface Batch {
  readonly changes: Change[];
  question: AbortController;
}

const pending = new WeakMap<LiveSession, Batch>();
const NOW = "Switch now";
const CANCEL = "Cancel changes";

function pendingChangesOf(live: LiveSession | undefined): string[] {
  if (live === undefined) {
    return [];
  }
  return pending.get(live)?.changes.map(({ label }) => label) ?? [];
}

function sameWork(before: AgyWork, after: AgyWork): boolean {
  return (
    before.owner === after.owner &&
    before.turn === after.turn &&
    after.tasks.every((task) => before.tasks.includes(task)) &&
    after.calls.every((call) => before.calls.includes(call)) &&
    after.steers.every((message) => before.steers.includes(message))
  );
}

function cancelChanges(live: LiveSession): void {
  const batch = pending.get(live);
  if (batch === undefined) {
    return;
  }
  pending.delete(live);
  batch.question.abort();
  live.pendingCwd = undefined;
  live.pendingModel = undefined;
  for (const change of batch.changes.toReversed()) {
    change.cancel();
  }
}

async function offerChange(state: AcpSessionState, live: LiveSession, batch: Batch): Promise<void> {
  const { connection } = live;
  const { signal } = batch.question;
  const before = connection.workAtRisk?.();
  const tasks = before?.tasks.map((task) => live.drawer.descriptionOf(task) ?? task) ?? [];
  const current = [state.currentModel, state.currentEffort, state.cwd].filter(Boolean).join(", ");
  const work = [
    "the current Gemini process",
    "its warm cache",
    "any running turn, commands and subagents",
    ...tasks,
  ].join(", ");
  const changes = pendingChangesOf(live).join(", ");
  const choice = await askOwnQuestion(state, {
    isPersistent: true,
    question: `Currently using ${current}. Waiting for Gemini to finish before applying ${changes}. Switching now ends ${work}. What should happen?`,
    choices: [
      { label: "Wait", description: "Apply when Gemini is idle. You can keep sending messages." },
      { label: NOW, description: "Interrupt that work and keep the conversation." },
      { label: CANCEL, description: "Keep the current settings and running work." },
    ],
    signal,
  });
  if (signal.aborted || state.isClosed || state.live !== live || pending.get(live) !== batch) {
    return;
  }
  if (choice === CANCEL) {
    cancelChanges(live);
  } else if (choice === NOW) {
    const after = connection.workAtRisk?.();
    if (
      before === undefined ||
      after === undefined ||
      !sameWork(before, after) ||
      connection.endForChange === undefined
    ) {
      warnPerson(
        state,
        "Gemini's work changed while the question was open. The changes are still queued for idle. Choose the setting again to interrupt the new work.",
      );
      return;
    }
    interruptAgyTurn(state);
    connection.endForChange((task) => live.drawer.endStoppedTask(task));
  }
}

/** Register the install at the real idle boundary. Never hold the input drain while the user decides. */
function atChangeBoundary(state: AcpSessionState, live: LiveSession, change: Change): void {
  if (live.connection.atIdle === undefined) {
    change.apply();
    return;
  }
  let waiting: Batch | undefined;
  let applied = false;
  live.connection.atIdle((): void => {
    applied = true;
    if (waiting !== undefined) {
      if (pending.get(live) !== waiting) {
        return;
      }
      waiting.question.abort();
      waiting.changes.shift();
      if (waiting.changes.length === 0) {
        pending.delete(live);
      }
    }
    if (state.isClosed || state.live !== live) {
      change.cancel();
    } else {
      change.apply();
    }
  });
  if (applied) {
    return;
  }
  const existing = pending.get(live);
  existing?.question.abort();
  const question = new AbortController();
  const batch: Batch = existing ?? { changes: [], question };
  batch.question = question;
  batch.changes.push(change);
  pending.set(live, batch);
  live.cancelChanges = (): void => cancelChanges(live);
  waiting = batch;
  void offerChange(state, live, batch).catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: could not present change options: ${describeError(error)}`);
    warnPerson(state, "The change is queued for idle. Choose the setting again to see interruption options.");
  });
}

export { atChangeBoundary, pendingChangesOf };
