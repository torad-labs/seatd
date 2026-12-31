import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { discardStreamQueue } from "../adapters/sqlite/stream-capture.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { ClusterRuntimeContext } from "../run/cluster-service.service.ts";
import { releaseCommandStreams, retireCommandStreams } from "../run/stream-command.adapter.ts";
import { hasExpiredWait } from "../run/stream-delivery.policy.ts";
import { pollDaemonStreamBatch } from "../run/stream-observer.adapter.ts";
import { releaseDaemonStreams } from "../run/stream-subscription.adapter.ts";
import { nextTimerDueMs } from "../run/stream-timer.adapter.ts";

const WAIT_POLL_MS = 10;
/** Nothing is delivered while an action runs, so this only bounds how long an arrival is not yet durable. */
const CAPTURE_POLL_MS = 100;

const activePolls = new WeakMap<Endpoints, Map<string, Promise<unknown>>>();

/** A capture still in flight when its action settles must commit before the run's own wait reads the same cursors. */
async function runSerializedStreamPoll<T>(
  rows: Endpoints,
  run: string,
  options: { poll(): Promise<T> },
): Promise<T> {
  const polls = activePolls.get(rows) ?? new Map<string, Promise<unknown>>();
  activePolls.set(rows, polls);
  const prior = polls.get(run) ?? Promise.resolve();
  const gate = Promise.withResolvers<void>();
  const queued = prior.then(() => gate.promise);
  polls.set(run, queued);
  await prior;
  try {
    return await options.poll();
  } finally {
    gate.resolve();
    if (polls.get(run) === queued) {
      polls.delete(run);
    }
  }
}

/** Runs `poll` again after each pause until `stop` aborts. A timer chain, as a wait can last for days. */
function pollUntilStopped(
  poll: () => Promise<void>,
  options: { readonly everyMs: number; readonly stop: AbortSignal },
): Promise<void> {
  const { everyMs, stop } = options;
  const ended = Promise.withResolvers<void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const step = (): void => {
    timer = undefined;
    void poll().then(() => {
      if (stop.aborted) {
        ended.resolve();
      } else {
        timer = setTimeout(step, everyMs);
      }
    }, ended.reject);
  };
  stop.addEventListener("abort", () => {
    // Between two polls. A poll under way ends by itself: cutting off a channel read would lose its signal.
    if (timer !== undefined) {
      clearTimeout(timer);
      ended.resolve();
    }
  });
  step();
  return ended.promise;
}

/** Keeps what arrives while the run is busy. A stream that cannot be read fails the wait that follows, not the action. */
async function captureStreams(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  journal: ReactionStore,
): Promise<void> {
  const deadline = Math.min(journal.read(row.run).cut.deadline, Date.now() + row.plan.objective.timeoutMs);
  const limit = { deadline, signal: ctx.signal };
  const streams = (row.plan.caps ?? []).filter((cap) => cap.kind === "daemon-stream");
  const batches = await Promise.allSettled(
    streams.map((capability) =>
      pollDaemonStreamBatch(ctx.root, { run: row.run, capability, store: ctx.rows, limit }),
    ),
  );
  const at = Date.now();
  for (const result of batches) {
    if (result.status === "fulfilled") {
      ctx.rows.commitStreamBatch(row.run, {
        ...result.value,
        journal,
        subject: row.subject,
        at,
        isEnqueueOnly: true,
      });
    }
  }
}

async function withBackgroundStreamCapture(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly journal: ReactionStore; run(): Promise<void> },
): Promise<void> {
  const { journal } = options;
  if (!row.plan.caps?.some((cap) => cap.kind === "daemon-stream")) {
    await options.run();
    return;
  }
  const settled = new AbortController();
  const capture = async (): Promise<void> => {
    const { phase } = journal.read(row.run).cut;
    if (phase !== "waiting" && phase !== "closed" && !ctx.signal.aborted) {
      await runSerializedStreamPoll(ctx.rows, row.run, { poll: () => captureStreams(ctx, row, journal) });
    }
  };
  const outcomes = await Promise.allSettled([
    options.run().finally(() => settled.abort()),
    pollUntilStopped(capture, { everyMs: CAPTURE_POLL_MS, stop: settled.signal }),
  ]);
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      throw outcome.reason;
    }
  }
}

/** Holds an attached run, which no timer wakes, until an event, an input or a deadline moves it. */
async function holdForStreams(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly journal: ReactionStore; poll(): Promise<number> },
): Promise<void> {
  const { journal, poll } = options;
  const { revision } = journal.read(row.run);
  const moved = new AbortController();
  await pollUntilStopped(
    async () => {
      ctx.signal.throwIfAborted();
      await poll();
      const now = journal.read(row.run);
      if (now.revision !== revision || hasExpiredWait(now.cut, Date.now())) {
        moved.abort();
      }
    },
    { everyMs: WAIT_POLL_MS, stop: moved.signal },
  );
}

/** When a waiting run next has to look at its streams. Only a timer knows it can look later. */
function nextStreamWakeDeadline(rows: Endpoints, row: Lifetime, runDeadline: number): number {
  const soonest = Date.now() + WAIT_POLL_MS;
  const due = (row.plan.caps ?? [])
    .filter((cap) => cap.kind === "daemon-stream")
    .map((cap) => {
      if (cap.source === "timer") {
        return Math.max(soonest, nextTimerDueMs(cap, rows.readStreamCursor(row.run, cap.id)));
      }
      return soonest;
    });
  return Math.min(runDeadline, ...due);
}

function releaseAllStreams(rows: Endpoints, options?: { onError?(error: unknown): void }): void {
  try {
    releaseCommandStreams(rows, options);
  } finally {
    releaseDaemonStreams(rows);
  }
}

async function retireRunStreams(
  ctx: { readonly rows: Endpoints; readonly store: WorkflowStore },
  run: string,
): Promise<void> {
  await activePolls.get(ctx.rows)?.get(run);
  try {
    releaseDaemonStreams(ctx.rows, run);
    await retireCommandStreams(ctx.rows, run);
  } finally {
    discardStreamQueue(ctx.store.db, run);
  }
}

function hasActiveStreamPoll(rows: Endpoints, run: string): boolean {
  return activePolls.get(rows)?.has(run) === true;
}

export {
  hasActiveStreamPoll,
  holdForStreams,
  nextStreamWakeDeadline,
  releaseAllStreams,
  retireRunStreams,
  runSerializedStreamPoll,
  withBackgroundStreamCapture,
};
