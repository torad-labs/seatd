import { expect, test } from "bun:test";
import { readPipeAction } from "@seatd/protocol/pipe-actions";
import type { AdapterCatalog, Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorStreamEvent } from "@seatd/protocol/pipe-translators.types";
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
import { PASSTHROUGH_REQUIREMENTS, passthroughTranslator } from "./passthrough-translator.service.ts";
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
      name: "filter-conv",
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
  const opened = await openTranslator(
    filterTranslator({ interfaces: ["conversation@1"], actions: ["input"] }),
    { source: "pipe:f", sessionId: "s1", actor: "watcher", generation: 1, catalog: AGY_WORKFLOW_CATALOG },
  );
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  const kept = await opened.session.onStream(
    factEvent(makeFact("f1", "turnOpened", { payload: { turn: "1:t1", opener: null } }), 1),
  );
  expect(kept.frames).toHaveLength(1);
  const dropped = await opened.session.onStream(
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
  const allowedAct = await opened.session.onClient(
    JSON.stringify({ name: "input", payload: { text: "hi" } }),
  );
  expect(readPipeAction(requireAction(allowedAct.actions).pipeAction).ok).toBe(true);
  const blockedAct = await opened.session.onClient(
    JSON.stringify({ name: "interrupt", payload: { turn: "1:t1" } }),
  );
  expect(blockedAct.actions).toEqual([]);
  await opened.session.close();
});

test("passthroughTranslator forwards raw stdout and stdin untouched while keeping observation live", async () => {
  const BinarySeq = 3;
  const observed: string[] = [];
  const opened = await openTranslator(
    passthroughTranslator({
      onObserve(event: TranslatorStreamEvent): void {
        observed.push(event.kind);
      },
    }),
    { source: "pipe:p", sessionId: "s1", actor: "desktop", generation: 1, catalog: AGY_WORKFLOW_CATALOG },
  );
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  const rawOut = await opened.session.onStream({
    kind: "output",
    child: 1,
    seq: 1,
    at: STEP_MS,
    descriptor: "stdout",
    text: "exact \r bytes\n",
  });
  expect(rawOut.frames).toEqual(["exact \r bytes\n"]);
  const stderrOut = await opened.session.onStream({
    kind: "output",
    child: 1,
    seq: 2,
    at: TIME_TWENTY,
    descriptor: "stderr",
    text: "warn\n",
  });
  expect(stderrOut.frames).toEqual([]);
  const clientRaw = await opened.session.onClient('{"type":"user","raw":true}\n');
  expect(clientRaw.rawInput).toEqual(['{"type":"user","raw":true}\n']);
  const binary = await opened.session.onStream({
    kind: "output",
    descriptor: "stdout",
    child: 1,
    seq: BinarySeq,
    at: TIME_TWENTY,
    base64: "/wA=",
  });
  expect(binary.rawBytes).toEqual([Uint8Array.fromBase64("/wA=")]);
  expect(observed).toEqual(["output", "output", "output"]);
  expect(PASSTHROUGH_REQUIREMENTS.requiredInterfaces).toEqual([]);
  await opened.session.close();
});

test("stackTranslators layers an agy workflow declarative add-on over desktopTranslator", async () => {
  const stacked = stackTranslators(desktopTranslator({ model: "gem-4-neon" }), [
    declarativeTranslator(agyWorkflowAddonSpec()),
  ]);
  const opened = await openTranslator(stacked, {
    source: "pipe:agy-stack",
    sessionId: "sess-agy",
    actor: "desktop",
    generation: 1,
    catalog: AGY_WORKFLOW_CATALOG,
  });
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  const wfStart = await opened.session.onStream(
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
  await opened.session.onStream(
    factEvent(makeFact("t0", "turnOpened", { payload: { turn: "1:t1", opener: null } }), 2),
  );
  const turnEnd = await opened.session.onStream(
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
  await opened.session.close();
});

test("stackTranslators refuses a program without what one of its add-ons needs", async () => {
  const stacked = stackTranslators(desktopTranslator({ model: "gem-4-neon" }), [
    declarativeTranslator(agyWorkflowAddonSpec()),
  ]);
  const refusedCatalog: AdapterCatalog = { ...AGY_WORKFLOW_CATALOG, interfaces: ["conversation@1"] };
  const refused = await openTranslator(stacked, {
    source: "pipe:missing-addon",
    sessionId: "sess-2",
    actor: "desktop",
    generation: 1,
    catalog: refusedCatalog,
  });
  expect(refused.ok).toBe(false);
});
