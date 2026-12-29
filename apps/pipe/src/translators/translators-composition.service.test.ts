import { expect, test } from "bun:test";
import { readPipeAction } from "@seatd/protocol/pipe-actions";
import type { AdapterCatalog, Fields } from "@seatd/protocol/pipe-interfaces.types";
import {
  AGY_WORKFLOW_CATALOG,
  factEvent,
  makeFact,
  parseFrames,
  requireAction,
  STEP_MS,
} from "./_translator-test-fixtures.ts";
import { declarativeTranslator } from "./declarative-translator.service.ts";
import { desktopTranslator } from "./desktop-translator.service.ts";
import { filterTranslator } from "./filter-translator.service.ts";
import { passthroughTranslator } from "./passthrough-translator.service.ts";
import { translatorContract } from "./pipe-translator.contract.ts";
import { openTranslator } from "./pipe-translator.service.ts";
import { stackTranslators } from "./stack-translators.service.ts";
import { wireObject } from "./translator-wire.policy.ts";

const TIME_TWENTY = 20;
const USAGE_TOKENS = 5;

function agyWorkflowAddonSpec(): Fields {
  return {
    requirements: {
      translator: "agy-workflow-panel",
      requiredInterfaces: ["agy/workflow@1"],
      optionalInterfaces: [],
      requiredActions: [],
      optionalActions: [],
    },
    onFact: [
      {
        fact: "workflowRunStarted",
        frame: wireObject([
          ["type", "system"],
          ["subtype", "task_started"],
          ["task_id", "{payload.runId}"],
          ["task_type", "workflow_run"],
          ["description", "{payload.workflow}"],
          ["session_id", "{sessionId}"],
        ]),
      },
      {
        fact: "workflowRunEnded",
        frame: wireObject([
          ["type", "system"],
          ["subtype", "task_notification"],
          ["task_id", "{payload.runId}"],
          ["task_type", "workflow_run"],
          ["status", "{payload.status}"],
          ["session_id", "{sessionId}"],
        ]),
      },
    ],
    onClient: [],
  };
}

translatorContract("filterTranslator", {
  create: () =>
    filterTranslator({
      requiredInterfaces: ["conversation@1"],
      interfaces: ["conversation@1"],
      actions: ["input"],
    }),
  compatibleCatalog: AGY_WORKFLOW_CATALOG,
  incompatibleCatalog: {
    adapter: "empty",
    revision: "1",
    interfaces: [],
    facts: {},
    actions: {},
    evidenceKinds: ["process"],
  },
  clientLine: JSON.stringify({ name: "input", id: "act-1", payload: { text: "go" } }),
  streamEvent: factEvent(makeFact("f1", "turnOpened", { payload: { turn: "1:t1", opener: null } }), 1),
  staleFactEvent: factEvent(
    makeFact("f2", "turnEnded", {
      parents: ["f1"],
      payload: {
        turn: "1:t1",
        opener: null,
        contributors: [],
        unconfirmed: [],
        status: "succeeded",
        reply: "ok",
      },
    }),
    2,
  ),
});

translatorContract("passthroughTranslator", {
  create: () => passthroughTranslator(),
  compatibleCatalog: AGY_WORKFLOW_CATALOG,
  clientLine: "raw stdin line\n",
  streamEvent: { kind: "output", child: 1, seq: 1, at: STEP_MS, descriptor: "stdout", text: "raw stdout\n" },
  staleFactEvent: factEvent(makeFact("f1", "turnOpened", { payload: { turn: "1:t1", opener: null } }), 2),
});

test("filterTranslator keeps only declared interfaces/facts and allowed actions", async () => {
  const { session } = await openTranslator(
    filterTranslator({ interfaces: ["conversation@1"], actions: ["input"] }),
    { source: "pipe:f", sessionId: "s1", actor: "watcher", generation: 1, catalog: AGY_WORKFLOW_CATALOG },
  );
  const kept = await session.onStream(
    factEvent(makeFact("f1", "turnOpened", { payload: { turn: "1:t1", opener: null } }), 1),
  );
  expect(kept.frames).toHaveLength(1);
  const dropped = await session.onStream(
    factEvent(
      makeFact("f2", "usage", {
        payload: {
          quantity: USAGE_TOKENS,
          unit: "tokens",
          scope: "1:t1",
          mode: "incremental",
          measurement: "tokens",
          provenance: "p",
        },
      }),
      2,
    ),
  );
  expect(dropped.frames).toEqual([]);
  const allowedAct = await session.onClient(JSON.stringify({ name: "input", payload: { text: "hi" } }));
  expect(readPipeAction(requireAction(allowedAct.actions).pipeAction).ok).toBe(true);
  const blockedAct = await session.onClient(JSON.stringify({ name: "interrupt", payload: { turn: "1:t1" } }));
  expect(blockedAct.actions).toEqual([]);
  await session.close();
});

test("passthroughTranslator forwards raw stdout and stdin untouched", async () => {
  const BinarySeq = 3;
  const { session } = await openTranslator(passthroughTranslator(), {
    source: "pipe:p",
    sessionId: "s1",
    actor: "desktop",
    generation: 1,
    catalog: AGY_WORKFLOW_CATALOG,
  });
  const rawOut = await session.onStream({
    kind: "output",
    child: 1,
    seq: 1,
    at: STEP_MS,
    descriptor: "stdout",
    text: "exact \r bytes\n",
  });
  expect(rawOut.frames).toEqual(["exact \r bytes\n"]);
  const stderrOut = await session.onStream({
    kind: "output",
    child: 1,
    seq: 2,
    at: TIME_TWENTY,
    descriptor: "stderr",
    text: "warn\n",
  });
  expect(stderrOut.frames).toEqual([]);
  const clientRaw = await session.onClient('{"type":"user","raw":true}\n');
  expect(clientRaw.rawInput).toEqual(['{"type":"user","raw":true}\n']);
  const binary = await session.onStream({
    kind: "output",
    descriptor: "stdout",
    child: 1,
    seq: BinarySeq,
    at: TIME_TWENTY,
    base64: "/wA=",
  });
  expect(binary.rawBytes).toEqual([Uint8Array.fromBase64("/wA=")]);
  await session.close();
});

test("Desktop can open the workflow stack only when the catalog also supports the add-on", async () => {
  const stacked = stackTranslators(desktopTranslator({ model: "gem-4-neon" }), [
    declarativeTranslator(agyWorkflowAddonSpec()),
  ]);
  const client = { source: "pipe:agy-stack", sessionId: "sess-agy", actor: "desktop", generation: 1 };
  const missing: AdapterCatalog = { ...AGY_WORKFLOW_CATALOG, interfaces: ["conversation@1"] };
  await expect(openTranslator(stacked, { ...client, catalog: missing })).rejects.toThrow();
  const { session } = await openTranslator(stacked, { ...client, catalog: AGY_WORKFLOW_CATALOG });
  const wfStart = await session.onStream(
    factEvent(
      makeFact("w1", "workflowRunStarted", { payload: { runId: "wf-42", workflow: "nightly-verify" } }),
      1,
    ),
  );
  expect(parseFrames(wfStart.frames)[0]).toMatchObject(
    wireObject([
      ["type", "system"],
      ["subtype", "task_started"],
      ["task_id", "wf-42"],
      ["task_type", "workflow_run"],
      ["description", "nightly-verify"],
      ["session_id", "sess-agy"],
    ]),
  );
  await session.onStream(
    factEvent(makeFact("t0", "turnOpened", { payload: { turn: "1:t1", opener: null } }), 2),
  );
  const turnEnd = await session.onStream(
    factEvent(
      makeFact("t1", "turnEnded", {
        payload: {
          turn: "1:t1",
          opener: null,
          contributors: [],
          unconfirmed: [],
          status: "succeeded",
          reply: "all green",
        },
      }),
      2,
    ),
  );
  expect(parseFrames(turnEnd.frames).map((frame) => frame.type)).toEqual(["assistant", "result", "system"]);
  await session.close();
});
