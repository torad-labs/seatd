import type { CoreFact } from "@seatd/protocol/pipe-interfaces.types";
import {
  assistantTextFrame,
  cancelCardFrame,
  canUseToolFrame,
  sessionStateFrame,
  turnResultFrame,
  userEchoFrame,
} from "./desktop-translator.policy.ts";
import type { OpenPromptCard } from "./desktop-translator.types.ts";
import {
  backgroundTasksChangedFrame,
  type DesktopTaskRecord,
  taskNotificationFrame,
  taskStartedFrame,
  taskTypeFor,
} from "./desktop-translator-tasks.policy.ts";

interface DesktopFactHost {
  readonly sessionId: string;
  readonly pendingInputs: Map<string, { readonly uuid: string; readonly line: string; isEchoed: boolean }>;
  readonly openCards: Map<string, OpenPromptCard>;
  readonly tasks: Map<string, DesktopTaskRecord>;
  activeTurn: { readonly turn: string; readonly opener: string | null } | undefined;
  tokens: number;
  spendUsd: number;
  contextTokens: number | undefined;
  nextUuid(): string;
}

function handleInputFact(
  host: DesktopFactHost,
  fact: Extract<CoreFact, { readonly name: "input" }>,
): string[] {
  if (fact.payload.status !== "entered" && fact.payload.status !== "absorbed") {
    return [];
  }
  const pending = host.pendingInputs.get(fact.payload.input);
  if (pending === undefined || pending.isEchoed) {
    return [];
  }
  pending.isEchoed = true;
  return [userEchoFrame(host.sessionId, pending.line, { uuid: pending.uuid })];
}

function handleTurnEndedFact(
  host: DesktopFactHost,
  fact: Extract<CoreFact, { readonly name: "turnEnded" }>,
): string[] {
  const frames: string[] = [];
  if (fact.payload.status === "succeeded" && fact.payload.reply !== null && fact.payload.reply.length > 0) {
    frames.push(assistantTextFrame(host.sessionId, fact.payload.reply, { uuid: host.nextUuid() }));
  }
  frames.push(
    turnResultFrame({
      sessionId: host.sessionId,
      uuid: host.nextUuid(),
      userMessageUuid: fact.payload.opener ?? undefined,
      status: fact.payload.status,
      reply: fact.payload.reply,
      tokens: host.tokens,
      spendUsd: host.spendUsd,
      contextTokens: host.contextTokens,
    }),
  );
  host.activeTurn = undefined;
  frames.push(sessionStateFrame(host.sessionId, "idle", { uuid: host.nextUuid() }));
  return frames;
}

function handlePromptFact(
  host: DesktopFactHost,
  fact: Extract<CoreFact, { readonly name: "promptOpened" | "promptSettled" }>,
): string[] {
  // A replacement may reuse a native ID. Only the card the client actually saw may answer.
  const requestId = JSON.stringify([
    fact.generation,
    fact.payload.prompt,
    fact.payload.native,
    fact.payload.call,
  ]);
  if (fact.name === "promptOpened") {
    const { prompt, native, call, kind, tool, title, input, callFingerprint } = fact.payload;
    host.openCards.set(requestId, {
      prompt,
      native,
      call,
      kind,
      ...(tool !== undefined && { tool }),
      ...(title !== undefined && { title }),
      ...(input !== undefined && { input }),
      ...(callFingerprint !== undefined && { callFingerprint }),
    });
    return [
      canUseToolFrame({ requestId, toolUseId: call, kind, promptId: prompt, tool, title, input }),
      sessionStateFrame(host.sessionId, "requires_action", { uuid: host.nextUuid() }),
    ];
  }
  const { outcome } = fact.payload;
  const wasOpen = host.openCards.delete(requestId);
  const frames: string[] = [];
  if (wasOpen && (outcome === "withdrawn" || outcome === "lost")) {
    frames.push(cancelCardFrame(requestId));
  }
  if (host.openCards.size === 0) {
    let nextState: "running" | "idle" = "idle";
    if (host.activeTurn !== undefined) {
      nextState = "running";
    }
    frames.push(sessionStateFrame(host.sessionId, nextState, { uuid: host.nextUuid() }));
  }
  return frames;
}

function handleTaskFact(
  host: DesktopFactHost,
  fact: Extract<CoreFact, { readonly name: "taskStarted" | "taskEnded" }>,
): string[] {
  if (fact.name === "taskStarted") {
    const record: DesktopTaskRecord = {
      taskId: fact.payload.task,
      toolUseId: fact.id,
      taskType: taskTypeFor(fact.payload.kind),
      description: `${fact.payload.kind} (${fact.payload.owner})`,
      owner: fact.payload.owner,
      parent: fact.payload.parent,
      stop: fact.payload.stop,
    };
    host.tasks.set(record.taskId, record);
    return [
      taskStartedFrame(host.sessionId, record, { uuid: host.nextUuid() }),
      backgroundTasksChangedFrame(host.sessionId, [...host.tasks.values()], { uuid: host.nextUuid() }),
    ];
  }
  const existing = host.tasks.get(fact.payload.task);
  if (existing === undefined) {
    return [];
  }
  host.tasks.delete(fact.payload.task);
  let status: "completed" | "failed" | "stopped" = "stopped";
  if (fact.payload.status === "succeeded") {
    status = "completed";
  } else if (fact.payload.status === "failed") {
    status = "failed";
  }
  return [
    taskNotificationFrame(host.sessionId, existing, { status, uuid: host.nextUuid() }),
    backgroundTasksChangedFrame(host.sessionId, [...host.tasks.values()], { uuid: host.nextUuid() }),
  ];
}

function handleDesktopCoreFact(host: DesktopFactHost, fact: CoreFact): string[] {
  switch (fact.name) {
    case "input":
      return handleInputFact(host, fact);
    case "turnOpened":
      host.activeTurn = { turn: fact.payload.turn, opener: fact.payload.opener };
      return [sessionStateFrame(host.sessionId, "running", { uuid: host.nextUuid() })];
    case "turnEnded":
      return handleTurnEndedFact(host, fact);
    case "promptOpened":
    case "promptSettled":
      return handlePromptFact(host, fact);
    case "taskStarted":
    case "taskEnded":
      return handleTaskFact(host, fact);
    case "usage":
      if (fact.payload.measurement === "context") {
        host.contextTokens = fact.payload.quantity;
      } else if (fact.payload.measurement === "tokens") {
        host.tokens += fact.payload.quantity;
      } else if (fact.payload.measurement === "spend") {
        host.spendUsd = fact.payload.quantity;
      }
      return [];
    default:
      return [];
  }
}

export type { DesktopFactHost };
export { handleDesktopCoreFact };
