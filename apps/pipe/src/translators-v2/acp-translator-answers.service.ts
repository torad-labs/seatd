import type { CoreFact, CorePayloads } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import {
  agentMessageChunkFrame,
  jsonRpcError,
  jsonRpcResult,
  type RpcId,
  SERVER_ERROR_CODE,
} from "./acp-translator.policy.ts";

/* The one answer each prompt of an ACP client gets: from the turn that ran it, or that no turn will. */

type InputPayload = Extract<CoreFact, { readonly name: "input" }>["payload"];

interface AnswerHost {
  readonly sessionId: string;
  /** The request each message not answered yet came with. */
  readonly pendingPrompts: Map<string, RpcId>;
  activeTurn: string | undefined;
}

/** Answers a message no turn will run. One a turn has is answered by that turn's end. */
function answerUnrun(host: AnswerHost, { input, status, turn, reason }: InputPayload): string[] {
  const rpcId = host.pendingPrompts.get(input);
  if (rpcId === undefined || turn !== undefined) {
    return [];
  }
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

function answerTurn(host: AnswerHost, { opener, status, reply }: CorePayloads["turnEnded"]): string[] {
  host.activeTurn = undefined;
  const frames: string[] = [];
  if (status === "succeeded" && reply !== null && reply.length > 0) {
    frames.push(agentMessageChunkFrame(host.sessionId, reply));
  }
  const rpcId = host.pendingPrompts.get(opener ?? "");
  // A message given back is answered by the turn that runs it.
  if (opener === null || rpcId === undefined || status === "requeued") {
    return frames;
  }
  host.pendingPrompts.delete(opener);
  if (status === "succeeded") {
    frames.push(jsonRpcResult(rpcId, { stopReason: "end_turn" }));
  } else if (status === "interrupted") {
    frames.push(jsonRpcResult(rpcId, { stopReason: "cancelled" }));
  } else {
    frames.push(jsonRpcError(rpcId, SERVER_ERROR_CODE, { message: status }));
  }
  return frames;
}

export { answerTurn, answerUnrun };
