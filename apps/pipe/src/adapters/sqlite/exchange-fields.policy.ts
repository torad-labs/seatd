import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Command, Observation } from "../../stream/operation.types.ts";
import { failureOwner, failureSources } from "../../stream/operation-failure.policy.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";

/** Closed projection. No raw UUIDs, unknown keys, free text, credentials, tool inputs or error strings. */
function summary(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "boundary":
      return { intent: exchange.intent, fieldCount: Object.keys(exchange.fields).length };
    case "queueUpdate":
      return {
        target: alias(exchange.target),
        priority: exchange.priority,
        ...(typeof exchange.before === "string" && { before: alias(exchange.before) }),
      };
    case "unresolvedInput":
      return { source: "seatd", stage: exchange.stage ?? "pickup", cause: "missing_evidence" };
    case "pendingInput":
      return { source: "native_terminal", count: exchange.count };
    case "inputReceipt":
      return { step: exchange.step, source: "native_transcript", members: exchange.members.map(alias) };
    case "terminalGesture":
      return {
        source: "seatd",
        action: exchange.action,
        target: alias(exchange.target),
        count: exchange.count,
      };
    case "pendingRows":
      return { source: "native_terminal", previous: exchange.previous, members: exchange.members.map(alias) };
    case "nativePromotion":
      return { target: alias(exchange.target), count: exchange.count, source: "receipt_after_gesture" };
    case "withdrawal": {
      let selectedSource: "native_terminal" | "seatd";
      if (exchange.disposition === "native_recalled") {
        selectedSource = "native_terminal";
      } else {
        selectedSource = "seatd";
      }
      return {
        source: selectedSource,
        target: alias(exchange.target),
        disposition: exchange.disposition,
      };
    }
    default:
      return registrationSummary(exchange, alias);
  }
}
function registrationSummary(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "withdraw":
      return { target: alias(exchange.target) };
    case "review":
      return { callback: alias(exchange.callback), call: alias(exchange.call) };
    case "promptReview":
      return {
        callback: alias(exchange.callback),
        ...(exchange.inputId !== undefined && { input: alias(exchange.inputId) }),
      };
    case "nativeIdentity":
      return { conversation: alias(exchange.conversation) };
    case "selectModel":
      return {
        explicit: exchange.model !== undefined,
        ...(exchange.model !== undefined && { model: alias(exchange.model) }),
      };
    case "replaceTools":
      return { servers: exchange.names.length };
    case "toolRpc":
      return { server: alias(exchange.server), hasId: exchange.message.id !== undefined };
    case "toolRegistration":
      return {
        source: "seatd",
        bundled: exchange.isBundled,
        early: exchange.early,
        servers: exchange.servers,
        manifests: exchange.manifests,
        eager: exchange.eager,
        lookup: exchange.lookup.mode,
        lookupSource: exchange.lookup.source,
      };
    case "toolsListed":
      return {
        server: alias(exchange.server),
        count: exchange.count,
        characters: exchange.characters,
        eager: exchange.eager,
        cursor: exchange.hasCursor,
        lookup: exchange.lookup?.mode,
        lookupSource: exchange.lookup?.source,
      };
    default:
      return taskSummary(exchange, alias);
  }
}
function taskSummary(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "taskStarted":
    case "taskEnded":
      return {
        target: alias(exchange.task),
        call: alias(exchange.call),
        category: exchange.category,
        outcome: exchange.outcome ?? "open",
      };
    case "childMessage":
      return {
        child: alias(exchange.child),
        parent: alias(exchange.parent),
        step: exchange.step,
        item: exchange.contentBlock.kind,
        ...("call" in exchange.contentBlock && { call: alias(exchange.contentBlock.call) }),
      };
    case "childProgress":
      return { child: alias(exchange.child), step: exchange.step };
    case "transport":
      return { status: exchange.status };
    case "pickup":
      return {
        step: exchange.step,
        ...(exchange.count !== undefined && {
          ordinal: exchange.ordinal,
          count: exchange.count,
          source: "correlation",
        }),
      };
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
      return {
        cancelQueued: exchange.shouldCancelQueued === true,
        cancelLoopWakeups: exchange.shouldCancelLoopWakeups === true,
        ...(exchange.target !== undefined && { target: alias(exchange.target) }),
      };
    case "waiting":
      return { waiting: exchange.isWaiting, count: exchange.previews.length };
    case "open":
      return {
        servers: exchange.tools?.names.length ?? 0,
        lookup: exchange.lookup?.mode,
        lookupSource: exchange.lookup?.source,
        hasReview: exchange.review !== undefined || Boolean(exchange.desktop?.reviews.length),
        ...(exchange.desktop && {
          promptHooks: exchange.desktop.prompts.length,
          instructionLength: exchange.desktop.instructions.length,
          unavailableOptions: exchange.desktop.omitted.length,
        }),
        folders: exchange.folders?.length ?? 0,
        hasModel: exchange.model !== undefined,
        hasEffort: exchange.effort !== undefined,
      };
    case "defer":
    case "submit":
    case "steer":
      return {
        ...("origin" in exchange && { origin: exchange.origin }),
        lengths: exchange.parts.map((part) => part.length),
      };
    case "decision":
      return {
        source: "originating_endpoint",
        verdict: exchange.verdict,
        ...(exchange.call !== undefined && { call: alias(exchange.call) }),
        ...(exchange.updatedPermissions && { permissionEdits: exchange.updatedPermissions.length }),
      };
    default:
      return resultSummary(exchange, alias);
  }
}
function resultSummary(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "ready":
      return {
        ...(exchange.conversation !== undefined && { conversation: alias(exchange.conversation) }),
        ...(exchange.hasQueuePromotion === true && { queuePromotion: true }),
        hasModel: exchange.model !== undefined,
      };
    case "progress":
      return { step: exchange.step, length: exchange.text.length, isDone: exchange.state === "DONE" };
    case "stopHook":
      return { termination: exchange.termination ?? "absent", idle: exchange.isIdle, step: exchange.step };
    case "terminal":
      return {
        source: "execution_endpoint",
        ...((exchange.result.source === "stop_and_planner" ||
          exchange.result.source === "terminal_and_planner") && {
          evidence: exchange.result.source,
          step: exchange.result.step,
        }),
        status: exchange.status,
        hasUsage: exchange.result.usage !== undefined,
      };
    case "taskOutput":
    case "stopTask":
      return {
        ...("target" in exchange && { target: alias(exchange.target) }),
        ...("isByPerson" in exchange && { isByPerson: exchange.isByPerson }),
      };
    case "ask":
      return { call: alias(exchange.call), hasChild: exchange.child !== undefined };
    default:
      return responseSummary(exchange, alias);
  }
}
// Record only the protocol's fixed outcomes and option names.
function stopSummary(facts: JsonRecord): JsonRecord {
  let source = "native_stop";
  if (facts.stopped === true && facts.reason !== "terminal_custom_hook") {
    source = "process_stop";
  }
  const omitted = facts[wireNames.seatdUnavailable];
  return {
    source,
    ...(facts.interrupted === true && { interrupted: true }),
    ...(facts.stopped === true && { stopped: true }),
    ...(facts.reason === "terminal_custom_hook" && { reason: "terminal_custom_hook" }),
    ...(Array.isArray(omitted) && {
      [wireNames.seatdUnavailable]: omitted.filter(
        (key) => key === wireNames.cancelQueued || key === wireNames.cancelLoopWakeups,
      ),
    }),
  };
}
function ackSummary(facts: JsonRecord, alias: (id: string) => string): JsonRecord {
  if (facts.interrupted === true || facts.stopped === true) {
    return stopSummary(facts);
  }
  if (facts.requested === true) {
    return { source: "seatd", requested: true };
  }
  if (facts.notice_only === true) {
    return { source: "seatd", noticeOnly: true };
  }
  if (facts.seatd_source === "registration") {
    return { source: "seatd", registration: true };
  }
  if (facts.outcome === "applied" || facts.outcome === "too_late") {
    let selectedSource: "native_terminal" | "seatd";
    if (facts.source === "native_terminal") {
      selectedSource = "native_terminal";
    } else {
      selectedSource = "seatd";
    }
    return {
      outcome: facts.outcome,
      source: selectedSource,
    };
  }
  if (facts.source === "native_picker") {
    const model = facts.selected_model;
    return {
      source: "native_picker",
      ownerSelection: true,
      ...(typeof model === "string" && { model: alias(model) }),
    };
  }
  return {};
}
function responseSummary(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "ack":
      return ackSummary(exchange.facts, alias);
    case "callbackIssue":
    case "unavailable":
      return {
        reason: exchange.reason,
        source: failureOwner(exchange.reason),
        cause: failureSources[exchange.reason],
      };
    case "lost":
      return { source: "seatd", cause: "unknown_outcome" };
    case "hostReply":
    case "cancel":
      return {
        source: "originating_endpoint",
        ...(exchange.kind === "cancel" && exchange.error && { callbackError: exchange.error }),
      };
    case "unmapped":
      return { operationAlias: alias(exchange.name) };
    default:
      return {};
  }
}

export { summary };
