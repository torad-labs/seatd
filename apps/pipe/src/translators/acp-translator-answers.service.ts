import type { CoreFact, CorePayloads } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import {
  agentMessageChunkFrame,
  jsonRpcError,
  jsonRpcResult,
  type RpcId,
  SERVER_ERROR_CODE,
} from "./acp-translator.policy.ts";

/* The one answer each prompt of an ACP client gets: from the turn that had it, or that no turn will. */

type InputPayload = Extract<CoreFact, { readonly name: "input" }>["payload"];

interface PendingPrompt {
  readonly rpcId: RpcId;
  /** The client cancelled it, whether or not a turn had it by then. */
  isCancelled: boolean;
}

interface OpenTurn {
  readonly turn: string;
  readonly opener: string | null;
  /** The program was asked to stop it. */
  isInterrupted: boolean;
}

interface AnswerHost {
  readonly sessionId: string;
  /** Each message not answered yet. */
  readonly pendingPrompts: Map<string, PendingPrompt>;
  activeTurn: OpenTurn | undefined;
}

/** Answers a message no turn will run. A turn's end answers its opener, and those nobody knows it read. */
function answerUnrun(host: AnswerHost, { input, status, turn, reason }: InputPayload): string[] {
  const prompt = host.pendingPrompts.get(input);
  const isTurns = turn !== undefined && (status === "uncertain" || host.activeTurn?.opener === input);
  if (prompt === undefined || isTurns) {
    return [];
  }
  const { rpcId } = prompt;
  if (status === "withdrawn") {
    host.pendingPrompts.delete(input);
    return [jsonRpcResult(rpcId, { stopReason: "cancelled" })];
  }
  if (status !== "dropped" && status !== "uncertain") {
    return [];
  }
  host.pendingPrompts.delete(input);
  let message: string = status;
  if (isName(reason)) {
    message = reason;
  }
  return [jsonRpcError(rpcId, SERVER_ERROR_CODE, { message })];
}

function answerPrompt(
  host: AnswerHost,
  input: string,
  status: CorePayloads["turnEnded"]["status"] | "uncertain",
): string[] {
  const prompt = host.pendingPrompts.get(input);
  if (prompt === undefined) {
    return [];
  }
  host.pendingPrompts.delete(input);
  if (status === "succeeded") {
    return [jsonRpcResult(prompt.rpcId, { stopReason: "end_turn" })];
  }
  if (status === "interrupted") {
    return [jsonRpcResult(prompt.rpcId, { stopReason: "cancelled" })];
  }
  return [jsonRpcError(prompt.rpcId, SERVER_ERROR_CODE, { message: status })];
}

/** Answers every message the turn had: the one that opened it, and those that joined it. */
function answerTurn(
  host: AnswerHost,
  { opener, contributors, unconfirmed, status, reply }: CorePayloads["turnEnded"],
): string[] {
  host.activeTurn = undefined;
  const frames: string[] = [];
  if (status === "succeeded" && reply !== null && reply.length > 0) {
    frames.push(agentMessageChunkFrame(host.sessionId, reply));
  }
  // A message given back is answered by the turn that runs it.
  if (opener !== null && status !== "requeued") {
    frames.push(...answerPrompt(host, opener, status));
  }
  frames.push(...contributors.flatMap((input) => answerPrompt(host, input, status)));
  let unread: "interrupted" | "uncertain" = "uncertain";
  if (status === "interrupted") {
    unread = status;
  }
  frames.push(...unconfirmed.flatMap((input) => answerPrompt(host, input, unread)));
  return frames;
}

export type { OpenTurn, PendingPrompt };
export { answerTurn, answerUnrun };
