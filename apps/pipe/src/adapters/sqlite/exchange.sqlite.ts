import {failureSources,failureOwner} from "../../stream/operation-failure.policy.ts";
import { Database } from "bun:sqlite";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Command, Dispatch, Observation } from "../../stream/operation.types.ts";

// Only catalog tokens can appear verbatim. These patterns never govern model selection.
const catalogModel = /^(?:gemini-(?:helium|4-neon|4-carbon)(?:-(?:minimal|low|medium|high|xhigh|max))?|claude-antigravity--gem-(?:helium|4-neon|4-carbon)(?:\[1m\])?)$/u;
const nativeModelId = /^[\w.-]+$/u;
const catalogEffort = /^(?:minimal|low|medium|high|xhigh|max)$/u;

function modelField(
  key: "requestedModel" | "selectedModel" | "requestedEffort" | "effort",
  token: unknown,
  alias: (id: string) => string,
): JsonRecord {
  if (typeof token !== "string" || token.trim().length === 0) {
    return {};
  }
  const isEffort = key === "requestedEffort" || key === "effort";
  if ((isEffort && catalogEffort.test(token)) || (!isEffort && catalogModel.test(token))) {
    return { [key]: token };
  }
  return { [`${key}Alias`]: alias(token) };
}

function pickerEvidence(facts: JsonRecord, alias: (id: string) => string): JsonRecord {
  const model = facts.selected_model;
  if (facts.source !== "native_picker" || typeof model !== "string" || !nativeModelId.test(model)) {
    return {};
  }
  return {
    source: "native_picker",
    ownerSelection: true,
    ...modelField("selectedModel", model, alias),
    ...modelField("effort", facts.effort, alias),
  };
}

function boundaryDetails(command: Extract<Command, { kind: "boundary" }>): JsonRecord {
  const { intent } = command;
  if (intent === "mcp.status") {
    const { shouldIncludeConfigErrors } = command;
    return { intent, ...(typeof shouldIncludeConfigErrors === "boolean" && { shouldIncludeConfigErrors }) };
  }
  return { intent, fieldCount: Object.keys(command.fields).length };
}

/** Closed projection. No raw UUIDs, unknown keys, free text, credentials, tool inputs or error strings. */
function summary(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "boundary":
      return boundaryDetails(exchange);
    case "queueUpdate":
      return {
        target: alias(exchange.target),
        priority: exchange.priority,
        ...(typeof exchange.before === "string" && { before: alias(exchange.before) }),
      };
    case "unresolvedInput":return {source:"seatd",cause:"missing_evidence"};
    case "pendingInput": return {source:"native_terminal",count:exchange.count};
    case "inputReceipt": return {step:exchange.step,source:"native_transcript",members:exchange.members.map(alias)};
    case "terminalGesture":return {source:"seatd",action:exchange.action,target:alias(exchange.target),count:exchange.count};
    case "pendingRows":return {source:"native_terminal",previous:exchange.previous,members:exchange.members.map(alias)};
    case "nativePromotion":return {target:alias(exchange.target),count:exchange.count,source:"receipt_after_gesture"};
    case "withdrawal":
      return { source:exchange.disposition==="native_recalled"?"native_terminal":"seatd", target:alias(exchange.target), disposition:exchange.disposition };
    case "withdraw":
      return { target: alias(exchange.target) };
    case "review":
      return { callback: alias(exchange.callback), call: alias(exchange.call) };
    case "selectModel":
      return { explicit: exchange.model !== undefined, ...modelField("requestedModel", exchange.model, alias) };
    case "replaceTools":return {servers:exchange.names.length};
    case "toolRpc":
      return {server:alias(exchange.server),hasId:exchange.message.id!==undefined};
    case "toolRegistration":
      return {source:"seatd",bundled:exchange.bundled,early:exchange.early,servers:exchange.servers,manifests:exchange.manifests,eager:exchange.eager,
        lookup:exchange.lookup.mode,lookupSource:exchange.lookup.source};
    case "toolsListed":
      return {server:alias(exchange.server),count:exchange.count,characters:exchange.characters,
        eager:exchange.eager,cursor:exchange.cursor,lookup:exchange.lookup?.mode,lookupSource:exchange.lookup?.source};
    case "taskStarted":
    case "taskEnded":
      return {
        target: alias(exchange.task),
        call: alias(exchange.call),
        category: exchange.category,
        outcome: exchange.outcome ?? "open",
      };
    case "childMessage":
      return {child:alias(exchange.child),parent:alias(exchange.parent),step:exchange.step,item:exchange.item.kind,...("call" in exchange.item && {call:alias(exchange.item.call)})};
    case "childProgress":
      return { child: alias(exchange.child), step: exchange.step };
    case "transport":return {status:exchange.status};
    case "pickup":return {step:exchange.step,...(exchange.count && {ordinal:exchange.ordinal,count:exchange.count,source:"correlation"})};
    case "ownerRead":
    case "toolProgress":
      return { step: exchange.step };
    default:
      return detail(exchange, alias);
  }
}
function detail(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "interrupt":
      return {cancelQueued:exchange.cancelQueued===true,cancelLoopWakeups:exchange.cancelLoopWakeups===true,
        ...(exchange.target && {target:alias(exchange.target)})};
    case "waiting":
      return { waiting: exchange.isWaiting, count: exchange.previews.length };
    case "open":
      return {
        servers:exchange.tools?.names.length??0,
        lookup:exchange.lookup?.mode,lookupSource:exchange.lookup?.source,
        hasReview: exchange.review !== undefined || !!exchange.desktop?.reviews.length,
        ...(exchange.desktop && {promptHooks:exchange.desktop.prompts.length,instructionLength:exchange.desktop.instructions.length,unavailableOptions:exchange.desktop.omitted.length}),
        folders: exchange.folders?.length ?? 0,
        hasModel: exchange.model !== undefined,
        hasEffort: exchange.effort !== undefined,
        ...modelField("requestedModel", exchange.model, alias),
        ...modelField("requestedEffort", exchange.effort, alias),
      };
    case "defer":
    case "submit":
    case "steer":
      return { ...("origin" in exchange && {origin:exchange.origin}), lengths: exchange.parts.map((part) => part.length) };
    case "decision":
      return { source:"originating_endpoint", verdict: exchange.verdict,
        ...(exchange.call && {call:alias(exchange.call)}),
        ...(exchange.updatedPermissions && {permissionEdits:exchange.updatedPermissions.length}) };
    case "ready":
      return {
        ...(exchange.conversation !== undefined && exchange.conversation !== "" && { conversation: alias(exchange.conversation) }),
        ...(exchange.queuePromotion === true && { queuePromotion: true }),
        hasModel: exchange.model !== undefined,
        ...(exchange.model !== undefined && { source: "execution_endpoint" }),
        ...modelField("selectedModel", exchange.model, alias),
      };
    case "progress":
      return { step: exchange.step, length: exchange.text.length, isDone: exchange.state === "DONE" };
    case "stopHook":
      return { termination: exchange.termination ?? "absent",idle:exchange.idle,step:exchange.step };
    case "terminal":
      return { source:"execution_endpoint", ...((exchange.result.source==="stop_and_planner"||exchange.result.source==="terminal_and_planner")&&{evidence:exchange.result.source,step:exchange.result.step}), status: exchange.status, hasUsage: exchange.result.usage !== undefined };
    case "taskOutput":
    case "stopTask":
      return {
        ...("target" in exchange && { target: alias(exchange.target) }),
        ...("isByPerson" in exchange && { isByPerson: exchange.isByPerson }),
      };
    case "ask":
      return { call: alias(exchange.call), hasChild: exchange.child !== undefined };
    case "ack":
      if(exchange.facts.outcome==="applied"||exchange.facts.outcome==="too_late")return {outcome:exchange.facts.outcome,source:exchange.facts.source==="native_terminal"?"native_terminal":"seatd"};
      return pickerEvidence(exchange.facts, alias);
    case "callbackIssue":
    case "unavailable":
      return { reason: exchange.reason, source:failureOwner(exchange.reason), cause:failureSources[exchange.reason] };
    case "lost":
      return { source:"seatd", cause:"unknown_outcome" };
    case "hostReply":
    case "cancel":
      return {source:"originating_endpoint",...(exchange.kind==="cancel"&&exchange.error&&{callbackError:true})};
    case "unmapped":
      return { operationAlias: alias(exchange.name) };
    default:
      return {};
  }
}

/** One fresh owner-only directory per binding. Never opened as an input to routing. */
function exchangeJournal(dir: string): {
  readonly path: string;
  write(
    exchange: Command | Observation,
    options: {
      readonly direction: "to-adapter" | "to-translator";
      readonly phase: "attempt" | "observation" | "outcome" | "failure" | Dispatch;
    },
  ): void;
  close(): void;
} {
  const path = `${dir}/exchange.sqlite`;
  const db = new Database(path, { create: true, readwrite: true });
  const salt = crypto.randomUUID();
  const alias = (id: string): string => new Bun.CryptoHasher("sha256", salt).update(id).digest("hex");
  try {
    db.run("PRAGMA busy_timeout = 2000");
    db.run(
      "CREATE TABLE exchange(seq INTEGER PRIMARY KEY, at_ms INTEGER, direction TEXT, operation TEXT, correlation TEXT, phase TEXT, data TEXT)",
    );
    const insert = db.prepare(
      "INSERT INTO exchange(at_ms,direction,operation,correlation,phase,data) VALUES(?,?,?,?,?,?)",
    );
    return {
      path,
      write(
        exchange: Command | Observation,
        options: {
          readonly direction: "to-adapter" | "to-translator";
          readonly phase: "attempt" | "observation" | "outcome" | "failure" | Dispatch;
        },
      ): void {
        const details = summary(exchange, alias);
        let { phase } = options;
        if (phase === "observation" && exchange.kind === "ack" && details.ownerSelection === true) {
          phase = "outcome";
        }
        insert.run(
          Date.now(),
          options.direction,
          exchange.kind,
          alias(exchange.id),
          phase,
          JSON.stringify(details),
        );
      },
      close: (): void => db.close(),
    };
  } catch (error: unknown) {
    db.close();
    throw error;
  }
}

function readJournal(path: string): unknown[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT seq,direction,phase,operation,correlation FROM exchange ORDER BY seq").all();
  } finally {
    db.close();
  }
}

export { exchangeJournal, readJournal };
