import type { JsonRecord } from "../../acp/acp-json.types.ts";
/** Only the isolated construction is available here. Supplied stimuli never represent native observations. */
import { readJournal } from "../../adapters/sqlite/exchange.sqlite.ts";
import type { Exchange } from "../../stream/_desktop-mock.adapter.ts";
import type { Observation } from "../../stream/operation.types.ts";
import { examples } from "../../translators/_desktop-events.ts";
import { uuid } from "../../translators/_desktop-samples.ts";
import { incoming } from "../../translators/desktop-callbacks.policy.ts";
import { desktopKeys } from "../../translators/desktop-keys.policy.ts";
import { outgoing } from "../../translators/desktop-requests.policy.ts";
import { callbackIntents, requestIntents } from "../../translators/desktop-vocabulary.policy.ts";
import { permission, questions, review } from "./_desktop-decisions.adapter.ts";
import {
  callerCases,
  controlsOf,
  type Effect,
  launch,
  order,
  type Scene,
  setup,
} from "./_desktop-scenes.adapter.ts";
import { activity, childrenOf, opportunity, recovery, streamOf } from "./_desktop-stream.adapter.ts";
import { witnessedTarget } from "./agy-direct-actions.adapter.ts";
import { observedReport } from "./agy-direct-report.service.ts";

interface OfflineReport {
  targetChecks: Record<string, boolean>;
  suppliedSteps: JsonRecord[];
  reports: Observation[];
  vocabulary: {
    outgoing: typeof outgoing;
    incoming: typeof incoming;
    requestIntents: typeof requestIntents;
    callbackIntents: typeof callbackIntents;
  };
  host: Scene["host"];
  trace: Scene["trace"];
  events: ReturnType<typeof examples>;
  records: Exchange[];
  effects: Effect[];
  journal: unknown[];
}
async function run(root: string): Promise<OfflineReport> {
  const scene = setup(root);
  const { client, adapter, owner, host, trace, effects, id } = scene;
  try {
    launch(scene);
    controlsOf(scene);
    callerCases(scene);
    review(scene);
    permission(scene);
    await questions(scene);
    activity(scene);
    childrenOf(scene);
    opportunity(scene);
    streamOf(scene);
    recovery(scene);
  } finally {
    await client.close();
  }
  if (adapter.owner !== undefined || adapter.actions !== undefined) {
    throw new Error("physical dependency created");
  }
  const journal = readJournal(client.path);
  return {
    ...evidence(owner, id),
    vocabulary: { outgoing, incoming, requestIntents, callbackIntents },
    host,
    trace,
    events: examples(),
    records: client.records,
    effects,
    journal,
  };
}
function evidence(
  owner: string,
  id: () => string,
): Pick<OfflineReport, "targetChecks" | "reports" | "suppliedSteps"> {
  const task = `${owner}/task-7`;
  const witness = { task, callId: "call-7", token: "synthetic" };
  const targetChecks = {
    exact: witnessedTarget(witness, owner, task) === task,
    call: witnessedTarget(witness, owner, "call-7") === task,
    sibling: witnessedTarget(witness, owner, `${owner}/task-8`) === undefined,
    foreign: witnessedTarget(witness, uuid(order.child), task) === undefined,
    absent: witnessedTarget(undefined, owner, task) === undefined,
    ambiguous: witnessedTarget("ambiguous", owner, task) === undefined,
    unreadable: witnessedTarget("unreadable", owner, task) === undefined,
    malformed: witnessedTarget({ ...witness, task: `${owner}/task-7/other` }, owner, "call-7") === undefined,
  };
  const suppliedSteps = [
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "first",
      [desktopKeys.inputTokens]: 7,
      [desktopKeys.outputTokens]: 2,
      [desktopKeys.cacheReadTokens]: 1,
    },
    { type: "PLANNER_RESPONSE", status: "ERROR", model: "unused", [desktopKeys.inputTokens]: 999 },
    {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "last",
      [desktopKeys.inputTokens]: 5,
      [desktopKeys.outputTokens]: 3,
      [desktopKeys.cacheReadTokens]: 2,
    },
  ];
  const reports = (["settings", "usage", "context"] as const).map((kind) =>
    observedReport({ kind, id: id() }, "initial", suppliedSteps.map((s) => JSON.stringify(s)).join("\n")),
  );
  return { targetChecks, reports, suppliedSteps };
}

export { run };
