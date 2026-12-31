import { expect, test } from "bun:test";
import { buildProgram } from "@seatd/program/compiler";
import type { Fields } from "@seatd/program/reactions";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "./_daemon-stand-in.ts";
import { launch } from "./program.service.ts";
import { type Binding, type Receipt, type Request, replay } from "./reactions.policy.ts";
import { type Checker, progress } from "./reactions.service.ts";

const START_AT_MS = 1000;
const PREMATURE_EXPIRE_AT_MS = 1020;
const FIRST_TIMER_DUE_MS = 1040;
const SECOND_TIMER_DUE_MS = 2040;

const DELAYED_POLLER_TS = `import { callerAction, delay, emit, on, port, program, reduce, stop } from "@seatd/program";
const PollTick = port<{ attempt: number; note: string }>("PollTick", { attempt: "number", note: "string" });
const Pending = port<{ attempt: number }>("Pending", { attempt: "number" });
const Ready = port<{ digest: string }>("Ready", { digest: "string" });
const poll = callerAction("poll", { attempt: "number", note: "string" });

export default program({
  name: "timer-poller",
  input: { targetRepo: "string", maxPolls: "number" },
  limit: 5,
  timeoutMs: 30_000,
  effects: {
    poll: {
      caller: true,
      input: { attempt: "number", note: "string" },
      outcomes: { Pending: Pending.schema, Ready: Ready.schema },
    },
  },
  initial: { repo: "", maxPolls: 0, attempts: 0, finalDigest: "" },
  reducers: [
    reduce("program.started", (_state, ev) => ({ repo: ev.targetRepo, maxPolls: ev.maxPolls })),
    reduce(Pending, (_state, ev) => ({ attempts: ev.attempt })),
    reduce(Ready, (_state, ev) => ({ finalDigest: ev.digest })),
  ],
  rules: [
    on({ when: "program.started", emits: [PollTick] }, (ev) =>
      delay(40, emit(PollTick, { attempt: 1, note: \`\${ev.targetRepo}#\${ev.subject}\` })),
    ),
    on({ when: PollTick, requests: [poll] }, (ev) => poll({ attempt: ev.attempt, note: ev.note })),
    on({ when: Pending, emits: [PollTick], stops: ["failure"] }, (ev, ctx) =>
      ev.attempt < ctx.state.maxPolls
        ? delay("1s", emit(PollTick, { attempt: ev.attempt + 1, note: \`\${ctx.state.repo}:retry\` }))
        : stop("failure"),
    ),
    on({ when: Ready, stops: ["success"] }, (_ev, ctx) =>
      stop("success", { repo: ctx.state.repo, finalDigest: ctx.state.finalDigest }),
    ),
  ],
});`;

function createRecordingChecker(binding: Binding, sentRequests: string[]): Checker {
  return {
    current: (): Binding => binding,
    send(req: Request): Promise<Receipt | undefined> {
      sentRequests.push(req.payload);
      return Promise.resolve(undefined);
    },
    lookup(): Promise<Receipt | undefined> {
      return Promise.resolve(undefined);
    },
  };
}

interface ClockHarness {
  readonly checker: Checker;
  getClock(): number;
  setClock(ms: number): void;
}

async function advanceTimerAndDeliverReceipt(
  journal: ReactionStore,
  runId: string,
  options: {
    readonly harness: ClockHarness;
    readonly outcome: string;
    readonly fields: Fields;
    readonly application: string;
  },
): Promise<void> {
  const { harness, outcome, fields, application } = options;
  await progress(journal, runId, {
    checker: harness.checker,
    now: harness.getClock,
    waitUntil(targetMs: number): Promise<void> {
      harness.setClock(targetMs);
      return Promise.resolve();
    },
  });
  await progress(journal, runId, { checker: harness.checker, now: harness.getClock });
  const sent = journal.read(runId);
  if (!sent.cut.request) {
    throw new Error("Expected dispatched poll request");
  }
  journal.commit(runId, sent.revision, {
    input: { kind: "receipt", receipt: { request: sent.cut.request, application, outcome, fields } },
    at: harness.getClock(),
  });
  await progress(journal, runId, { checker: harness.checker, now: harness.getClock });
}

async function setupPollerJournal(
  dirPath: string,
  store: WorkflowStore,
  runId: string,
): Promise<{ readonly journal: ReactionStore; readonly harness: ClockHarness; readonly sent: string[] }> {
  const progPath = `${dirPath}/poller.ts`;
  await Bun.write(progPath, DELAYED_POLLER_TS);
  const plan = await buildProgram(progPath);
  const journal = new ReactionStore(store);
  const admission = launch(
    { plan, input: "subj-1", inputFields: { targetRepo: "torad-labs/seatd", maxPolls: 3 }, run: runId },
    "launch-delay-1",
  );
  journal.admit(admission, START_AT_MS);
  let clockMs = START_AT_MS;
  const sent: string[] = [];
  const checker = createRecordingChecker(admission.binding, sent);
  const harness: ClockHarness = {
    checker,
    getClock: (): number => clockMs,
    setClock: (ms: number): void => {
      clockMs = ms;
    },
  };
  return { journal, harness, sent };
}

test("delay() arms a journaled timer wake, rejects premature expiry, advances on waitUntil, and replays offline without dummy awakeable ports", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], {});
  using store = new WorkflowStore(":memory:");
  const runId = "delay-run-1";
  const { journal, harness, sent } = await setupPollerJournal(dir.path, store, runId);

  await progress(journal, runId, { checker: harness.checker, now: harness.getClock });
  const waitingFirst = journal.read(runId);
  expect(waitingFirst.cut.timer).toMatchObject({ deadline: FIRST_TIMER_DUE_MS, status: "pending" });
  expect(() =>
    journal.commit(runId, waitingFirst.revision, { input: { kind: "expire" }, at: PREMATURE_EXPIRE_AT_MS }),
  ).toThrow("Deadline has not elapsed");

  await advanceTimerAndDeliverReceipt(journal, runId, {
    harness,
    outcome: "Pending",
    fields: { attempt: 1 },
    application: "caller:1",
  });
  expect(JSON.parse(sent[0] ?? "{}")).toMatchObject({
    arguments: { attempt: 1, note: "torad-labs/seatd#subj-1" },
  });
  expect(journal.read(runId).cut.timer).toMatchObject({ deadline: SECOND_TIMER_DUE_MS, status: "pending" });

  await advanceTimerAndDeliverReceipt(journal, runId, {
    harness,
    outcome: "Ready",
    fields: { digest: "sha256:ok" },
    application: "caller:2",
  });
  expect(JSON.parse(sent[1] ?? "{}")).toMatchObject({
    arguments: { attempt: 2, note: "torad-labs/seatd:retry" },
  });

  const finalCut = journal.read(runId).cut;
  expect(finalCut).toMatchObject({
    phase: "closed",
    disposition: "success",
    returned: { repo: "torad-labs/seatd", finalDigest: "sha256:ok" },
  });
  expect(replay(journal.history(runId))).toEqual(finalCut);
});
