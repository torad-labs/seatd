import { expect, test } from "bun:test";
import { cap, on, program, reduce } from "@seatd/program/program";
import { compileProgram } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import { SignalSubscriber } from "@seatd/signals/subscriber";
import type { TapAckRequest, TapDeltaPage, TapDeltaRequest, TapDeltaSource } from "@seatd/signals/types";
import { storeDirectory, withTapStore } from "./_tap.ts";
import { Choices } from "./choices.sqlite.ts";
import { ReactionStore } from "./reactions.sqlite.ts";
import { Taps } from "./taps.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const TIMEOUT_MS = 60_000;
const INITIAL_TOKENS = 12;
const INPUT_TOKENS = 128;
const OUTPUT_TOKENS = 42;
const TOTAL_TOKENS = 170;
const RETENTION = 16;
const REV_DISPATCH = 2;
const REV_RECEIPT = 3;
const REV_FINAL = 4;

const graderCap = cap.program("grader", {
  cmd: ["grader"],
  io: "jsonl",
  actions: {
    evaluate: {
      input: { mode: "string" },
      outcomes: {
        evaluated: {
          subject: "string",
          code: "string",
          suite: "string",
          inputTokens: "number",
          outputTokens: "number",
        },
      },
    },
  },
  signals: [
    {
      on: "evaluated",
      issuer: "grader",
      suite: "unit@1",
      label: "accuracy@1",
      translate: { ok: "pass", bad: "fail" },
      values: { pass: 1, fail: 0 },
      credit: { via: "operation.decision", role: "solver", policy: "isolated@1" },
    },
  ],
});

const ordinarySignalPlan = compileProgram(
  program({
    name: "ordinary-signals",
    caps: [graderCap],
    limit: 2,
    timeoutMs: TIMEOUT_MS,
    policy: {
      rule: "pick",
      role: "solver",
      checkpoint: "ckpt-1",
      visible: ["tokenCount"],
      limit: 1,
      mode: "model",
    },
    initial: { tokenCount: INITIAL_TOKENS, fast: "fast", slow: "slow" },
    reducers: [reduce({ id: "track", when: "evaluated" }, { tokenCount: "inputTokens" })],
    rules: [
      on({ id: "pick", when: "program.started", chooses: ["m"] }, ({ chooseMenu, request }) =>
        chooseMenu("m", {
          context: ["tokenCount"],
          options: {
            fast: request("grader.evaluate", { mode: "fast" }),
            slow: request("grader.evaluate", { mode: "slow" }),
          },
        }),
      ),
      on({ id: "done", when: "evaluated" }, ({ stop }) => stop("success")),
    ],
  }),
);

function inMemoryTapSource(taps: Taps): TapDeltaSource {
  return {
    deltas({ run, subscriber, revision, after, limit }: TapDeltaRequest): Promise<TapDeltaPage> {
      const page = taps.submit({ action: "deltas", id: run, subscriber, revision, after, limit }, "host");
      return Promise.resolve(JSON.parse(JSON.stringify(page)));
    },
    ack({ run, subscriber, revision, through }: TapAckRequest): Promise<{ readonly acknowledged: number }> {
      const reply = taps.submit({ action: "ack", id: run, subscriber, revision, through }, "host");
      return Promise.resolve(JSON.parse(JSON.stringify(reply)));
    },
  };
}

function seedCompletedTokenRun(store: WorkflowStore, runId: string): string {
  const now = Date.now();
  const journal = new ReactionStore(store);
  journal.admit(
    {
      principal: "host",
      launchKey: runId,
      binding: { launch: runId, realm: { run: runId, id: runId, revision: 1 }, child: runId, generation: 1 },
      input: "private",
      version: 1,
      plan: ordinarySignalPlan,
      objective: ordinarySignalPlan.objective,
    },
    now,
  );
  const choosing = journal.commit(runId, 0, { input: { kind: "reduce" }, at: now + 1 });
  new Choices(store).submit(
    {
      id: runId,
      action: "select",
      servedCheckpoint: "ckpt-1",
      selection: {
        run: runId,
        decision: "pick",
        revision: choosing?.choice?.revision ?? 1,
        checkpoint: "ckpt-1",
        option: "fast",
      },
    },
    "solver",
  );
  const { binding } = journal.admission(runId);
  const sent = journal.commit(runId, REV_DISPATCH, {
    input: { kind: "dispatch", binding },
    at: now + REV_DISPATCH,
  });
  if (!sent?.request) {
    throw new Error("Expected dispatched request");
  }
  const receipt = {
    request: sent.request,
    application: `app-${runId}`,
    outcome: "evaluated",
    fields: {
      subject: `case-${runId}`,
      code: "ok",
      suite: "unit@1",
      inputTokens: INPUT_TOKENS,
      outputTokens: OUTPUT_TOKENS,
    },
  };
  journal.commit(runId, REV_RECEIPT, { input: { kind: "receipt", receipt }, at: now + REV_RECEIPT });
  journal.commit(runId, REV_FINAL, { input: { kind: "reduce" }, at: now + REV_FINAL });
  return sent.request.operation;
}

test("permits and projects LLM token usage metrics across values, receipts, and annotations", () => {
  withTapStore((dbPath) => {
    using store = new WorkflowStore(dbPath);
    const operation = seedCompletedTokenRun(store, "tok-run");
    const taps = new Taps(store);
    const usageProfile: JsonObject = {
      id: "token-metrics",
      revision: 1,
      reader: "telemetry",
      retention: RETENTION,
      fields: [
        "values.tokenCount",
        "receipt.fields.inputTokens",
        "receipt.fields.outputTokens",
        "annotation.fields.totalTokens",
      ],
    };
    expect(taps.submit({ action: "subscribe", id: "tok-run", profile: usageProfile }, "host")).toEqual({
      subscribed: true,
    });
    taps.submit(
      {
        action: "annotate",
        id: "tok-run",
        record: {
          key: "usage",
          version: 1,
          operation,
          kind: "tokens",
          fields: { totalTokens: TOTAL_TOKENS },
        },
      },
      "host",
    );
    const page = taps.submit(
      {
        action: "deltas",
        id: "tok-run",
        subscriber: "token-metrics",
        revision: 1,
        after: 0,
        limit: RETENTION,
      },
      "telemetry",
    );
    expect(JSON.stringify(page)).toContain('"receipt.fields.inputTokens":128');
    expect(JSON.stringify(page)).toContain('"receipt.fields.outputTokens":42');
    expect(JSON.stringify(page)).toContain('"annotation.fields.totalTokens":170');
  });
});

test("rejects credential token field names in observation profile grants", () => {
  withTapStore((dbPath) => {
    using store = new WorkflowStore(dbPath);
    seedCompletedTokenRun(store, "cred-run");
    const taps = new Taps(store);
    for (const blocked of [
      "receipt.fields.token",
      "receipt.fields.authToken",
      "receipt.fields.access_token",
      "receipt.fields.refresh_token",
      "receipt.fields.sessionToken",
      "receipt.fields.secret_token",
      "receipt.fields.api_token",
      "receipt.fields.bearerToken",
      "receipt.fields.id_token",
      "annotation.fields.csrf_token",
    ]) {
      const badProfile: JsonObject = {
        id: "blocked",
        revision: 1,
        reader: "telemetry",
        retention: RETENTION,
        fields: [blocked],
      };
      expect(() => taps.submit({ action: "subscribe", id: "cred-run", profile: badProfile }, "host")).toThrow(
        "Invalid observation field grant",
      );
    }
  });
});

test("projects causal credit for ordinary outcomes that omit optional attestation booleans and split", async () => {
  using directory = storeDirectory();
  using store = new WorkflowStore(`${directory.path}/workflows.sqlite`);
  seedCompletedTokenRun(store, "credit-run");

  const taps = new Taps(store);
  taps.activate("credit-run");
  using signalStore = new SqliteSignalStore(`${directory.path}/signals.sqlite`);
  const subscriber = new SignalSubscriber(inMemoryTapSource(taps), signalStore);
  await subscriber.follow("credit-run", ordinarySignalPlan);

  const signalPage = signalStore.page({
    run: "credit-run",
    subscriber: "binding-grader",
    revision: 1,
    after: 0,
    limit: RETENTION,
  });
  expect(signalPage.changes).toMatchObject([
    { kind: "label", rule: "accuracy@1", label: "pass", sign: 1 },
    {
      kind: "allocation",
      rule: "accuracy@1",
      label: "pass",
      value: 1,
      sign: 1,
      recipient: { role: "solver", actor: "solver", checkpoint: "ckpt-1" },
    },
  ]);
});
