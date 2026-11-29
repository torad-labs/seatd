import type { JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * An in-memory Claude Desktop answering `ccd_session_mgmt` for one child session, the edge the `start_session`
 * model enforcer talks to over the parent's MCP channel. It keeps the child's model, effort and lifecycle the
 * way Desktop does: `starting` for a number of reads, a running turn that a `stop_session` ends after a number of
 * reads, `send_message` refused while the child is not ready, a model the child's own init can put back, and a model
 * Desktop puts the child on itself a moment after it started, which swaps its program and stops the turn it runs.
 * It also lists the parent's linked sessions, to which a test adds the one a proposal's card became.
 */

interface CcdSessionMgmtFakeOptions {
  readonly actualModel: string;
  readonly actualEffort?: string;
  readonly shouldFailSetModel?: boolean;
  /** `get_session` reads that report the child `starting` before it has started. */
  readonly startingReads?: number;
  /** `get_session` reads after a `stop_session` that still report the turn running. */
  readonly runningReadsAfterStop?: number;
  /** `send_message` calls refused because the child is still starting. */
  readonly refusedSends?: number;
  /** Delivered `send_message` calls after which the child's init puts `actualModel` back. */
  readonly revertedSends?: number;
  /**
   * After this many `get_session` reads, Desktop puts the child on `model` itself, which stops its running turn
   * unless the change came before the brief (`isBeforeBrief`).
   */
  readonly selfApplied?: {
    readonly model: string;
    readonly afterReads: number;
    readonly isBeforeBrief?: boolean;
  };
  /** The child already answered its brief with this, and its turn ended, by the time the enforcer looks. */
  readonly briefReply?: string;
}

/** A message Desktop delivered to the child, and the model the child ran it on. */
interface DeliveredMessage {
  readonly message: string;
  readonly model: string;
}

/** One of the parent's linked sessions, as `list_sessions({ linked: true })` lists it. */
interface LinkedRow {
  readonly sessionId: string;
  readonly title: string;
  readonly name?: string;
}

interface CcdSessionMgmtFake {
  readonly calls: Array<{ readonly tool: string; readonly args: JsonRecord }>;
  readonly sleeps: number[];
  readonly delivered: DeliveredMessage[];
  readonly forward: SdkMessageForwarder;
  sleep(milliseconds: number): Promise<void>;
  /** A session joins the parent's linked ones, as one the user started from a card does. */
  link(row: LinkedRow): void;
}

interface ChildState {
  model: string;
  effort: string | undefined;
  startingReads: number;
  runningReadsAfterStop: number;
  refusedSends: number;
  revertedSends: number;
  reads: number;
  isRunning: boolean;
  isStopping: boolean;
  readonly delivered: DeliveredMessage[];
  /** The child's transcript as `list_events` renders it, oldest first. */
  readonly transcript: string[];
  readonly linked: LinkedRow[];
}

function textReply(text: string, isError = false): JsonRecord {
  return {
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text }], ...(isError && { isError: true }) },
  };
}

function applyBySelf(child: ChildState, options: CcdSessionMgmtFakeOptions): void {
  if (options.selfApplied === undefined || child.reads !== options.selfApplied.afterReads) {
    return;
  }
  child.model = options.selfApplied.model;
  if (options.selfApplied.isBeforeBrief !== true) {
    child.isRunning = false;
    child.isStopping = false;
  }
}

function readSession(child: ChildState, options: CcdSessionMgmtFakeOptions): JsonRecord {
  applyBySelf(child, options);
  child.reads += 1;
  const isStarting = child.startingReads > 0;
  if (isStarting) {
    child.startingReads -= 1;
  } else if (child.isStopping && child.runningReadsAfterStop > 0) {
    child.runningReadsAfterStop -= 1;
  } else if (child.isStopping) {
    child.isRunning = false;
    child.isStopping = false;
  }
  return textReply(
    JSON.stringify({
      sessionId: "local_abc-123",
      isRunning: child.isRunning && !isStarting,
      ...(isStarting && { starting: true }),
      model: child.model,
      ...(child.effort !== undefined && { effort: child.effort }),
    }),
  );
}

function sendToChild(child: ChildState, actualModel: string, message: string): JsonRecord {
  if (child.refusedSends > 0) {
    child.refusedSends -= 1;
    return textReply(
      "Message not delivered: session local_abc-123 is still starting; its brief is delivered when it is ready. Message it after it reports back. (delivery: undelivered; message_id: m1)",
      true,
    );
  }
  child.isRunning = true;
  if (child.revertedSends > 0) {
    child.revertedSends -= 1;
    child.model = actualModel;
  }
  child.delivered.push({ message, model: child.model });
  child.transcript.push(`[user] ${message}`);
  return textReply("Message delivered to session local_abc-123; its turn has started. (delivery: delivered)");
}

function answer(child: ChildState, options: CcdSessionMgmtFakeOptions, call: JsonRecord): JsonRecord {
  const tool = stringField(call, "name") ?? "";
  const args = recordField(call, "arguments") ?? {};
  if (tool === "get_session") {
    return readSession(child, options);
  }
  if (tool === "list_sessions") {
    return textReply(JSON.stringify(child.linked));
  }
  if (tool === "list_events") {
    return textReply(`Session "Research" (idle)\n\n${child.transcript.join("\n")}`);
  }
  if (tool === "stop_session") {
    child.isStopping = child.isRunning;
    return textReply("Stopped.");
  }
  if (tool === "set_session_model" && options.shouldFailSetModel === true) {
    return textReply('Unknown model "bad-model".', true);
  }
  if (tool === "set_session_model") {
    child.model = stringField(args, "model") ?? child.model;
  }
  if (tool === "set_session_effort") {
    child.effort = stringField(args, "effort") ?? child.effort;
  }
  if (tool === "send_message") {
    return sendToChild(child, options.actualModel, stringField(args, "message") ?? "");
  }
  return textReply("ok");
}

function briefReplyLines(reply: string | undefined): string[] {
  if (reply === undefined) {
    return [];
  }
  return ["[assistant] (called mcp__ccd_turn__update_plan)", `[assistant] ${reply}`];
}

/** Creates a fake Desktop `ccd_session_mgmt` for one child that `start_session` just created. */
function createCcdSessionMgmtFake(options: CcdSessionMgmtFakeOptions): CcdSessionMgmtFake {
  const child: ChildState = {
    model: options.actualModel,
    effort: options.actualEffort,
    startingReads: options.startingReads ?? 0,
    runningReadsAfterStop: options.runningReadsAfterStop ?? 0,
    refusedSends: options.refusedSends ?? 0,
    revertedSends: options.revertedSends ?? 0,
    reads: 0,
    isRunning: options.briefReply === undefined,
    isStopping: false,
    delivered: [],
    transcript: ["[user] The brief", ...briefReplyLines(options.briefReply)],
    linked: [],
  };
  const calls: Array<{ readonly tool: string; readonly args: JsonRecord }> = [];
  const sleeps: number[] = [];
  const forward: SdkMessageForwarder = (serverName: string, message: JsonRecord) => {
    const params = recordField(message, "params") ?? {};
    calls.push({
      tool: `${serverName}.${stringField(params, "name") ?? ""}`,
      args: recordField(params, "arguments") ?? {},
    });
    return Promise.resolve(answer(child, options, params));
  };
  return {
    calls,
    sleeps,
    delivered: child.delivered,
    forward,
    sleep: (milliseconds: number): Promise<void> => {
      sleeps.push(milliseconds);
      return Promise.resolve();
    },
    link: (row: LinkedRow): void => {
      child.linked.push(row);
    },
  };
}

export { createCcdSessionMgmtFake, textReply };
