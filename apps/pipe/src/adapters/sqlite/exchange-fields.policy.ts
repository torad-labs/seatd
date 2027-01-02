import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Command, Observation } from "../../stream/operation.types.ts";
import { failureOwner, failureSources } from "../../stream/operation-failure.policy.ts";
import { modelField, typedModel } from "./exchange-model.policy.ts";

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
    case "inputReceipt":
      return { step: exchange.step, source: "native_transcript", members: exchange.members.map(alias) };
    case "withdrawal":
      return { source: "seatd", target: alias(exchange.target) };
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
      return { callback: alias(exchange.callback) };
    case "nativeIdentity":
      return { conversation: alias(exchange.conversation) };
    case "selectModel":
      return {
        explicit: exchange.model !== undefined,
        ...(exchange.effort !== undefined && { isEffort: true }),
        ...modelField("requestedModel", exchange.model, alias),
        ...(exchange.model !== undefined && { model: alias(exchange.model) }),
      };
    case "replaceTools":
      return { servers: exchange.servers.allNames.length };
    case "reconnectTools":
      return { server: alias(exchange.server) };
    case "switchTools":
      return { server: alias(exchange.server), on: exchange.isOn };
    case "toolRpc":
      return { server: alias(exchange.server), hasId: exchange.message.id !== undefined };
    case "toolRegistration":
      return {
        source: "seatd",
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
    case "message":
      return {
        ...("child" in exchange && { child: alias(exchange.child), parent: alias(exchange.parent) }),
        step: exchange.step,
        item: exchange.contentBlock.kind,
        ...("call" in exchange.contentBlock && { call: alias(exchange.contentBlock.call) }),
      };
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
    case "joined":
      return { step: exchange.step };
    default:
      return editorSummary(exchange, alias);
  }
}
/** What goes in and out of the owner's own editor and screen. Of a text, only its length. */
function editorSummary(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "handedBack":
      return {
        source: "native_notice",
        ...(exchange.text !== undefined && { length: exchange.text.length }),
      };
    case "draft":
      return { source: "native_editor", length: exchange.text.length };
    case "partial":
      return { step: exchange.step, length: exchange.text.length };
    case "partialEnd":
      return { step: exchange.step };
    case "surface":
      return { act: exchange.act };
    case "mode":
    case "selectMode":
      return { mode: alias(exchange.mode) };
    case "addFolder":
      return { folder: alias(exchange.path) };
    case "promoteByInterrupt":
      return { target: alias(exchange.target) };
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
        ...(exchange.returned?.length && { returned: exchange.returned.length }),
        ...(exchange.target !== undefined && { target: alias(exchange.target) }),
      };
    case "waiting":
      return { waiting: exchange.isWaiting, count: exchange.previews.length };
    case "open":
      return {
        servers: exchange.tools?.allNames.length ?? 0,
        lookup: exchange.lookup?.mode,
        lookupSource: exchange.lookup?.source,
        hasReview: Boolean(exchange.desktop?.reviews.length),
        ...(exchange.desktop && {
          promptHooks: exchange.desktop.prompts.length,
          instructionLength: exchange.desktop.instructions.length,
          unavailableOptions: exchange.desktop.omitted.length,
        }),
        folders: exchange.folders?.length ?? 0,
        hasModel: exchange.model !== undefined,
        hasEffort: exchange.effort !== undefined,
        ...modelField("requestedModel", exchange.model, alias),
        ...modelField("requestedEffort", exchange.effort, alias),
      };
    case "defer":
    case "submit":
    case "steer":
      return {
        ...("origin" in exchange && { origin: exchange.origin }),
        lengths: exchange.parts.map((part) => part.length),
        ...(exchange.files !== undefined && { files: exchange.files.length }),
      };
    case "decision":
      return {
        source: "originating_endpoint",
        verdict: exchange.verdict,
        ...(exchange.call !== undefined && { call: alias(exchange.call) }),
        ...(exchange.updatedPermissions && { permissionEdits: exchange.updatedPermissions.length }),
        ...(exchange.message !== undefined && { messageLength: exchange.message.length }),
        ...(exchange.isInterrupt === true && { interrupts: true }),
      };
    default:
      return resultSummary(exchange, alias);
  }
}
function resultSummary(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "ready":
      return {
        source: "execution_endpoint",
        ...modelField("selectedModel", exchange.model, alias),
        ...(exchange.conversation !== undefined && { conversation: alias(exchange.conversation) }),
        ...(exchange.hasQueuePromotion === true && { queuePromotion: true }),
        hasModel: exchange.model !== undefined,
      };
    case "stopHook":
      return { termination: exchange.termination, idle: exchange.isIdle };
    case "terminal":
      return {
        source: "execution_endpoint",
        ...(exchange.result.source === "stop_and_planner" && {
          evidence: exchange.result.source,
          step: exchange.result.step,
        }),
        ...((exchange.result.source === "native_transcript" ||
          exchange.result.source === "native_notice") && {
          evidence: exchange.result.source,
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
function responseSummary(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "ack":
      if (exchange.facts.notice_only === true) {
        return { source: "seatd", noticeOnly: true };
      }
      if (exchange.facts.seatd_source === "registration") {
        return { source: "seatd", registration: true };
      }
      if (exchange.facts.source === "native_notice") {
        // The owner's own notice that it stopped. The messages it handed back are each journaled by name.
        return { source: "native_notice", interrupted: exchange.facts.interrupted === true };
      }
      if (exchange.facts.source === "native_key") {
        // The owner's send-now key was typed. Nothing here says what the owner then did.
        return { source: "native_key" };
      }
      return typedModel(exchange.facts, alias);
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
