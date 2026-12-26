import type { CallApproval, JsonRecord, SdkBridgeOptions } from "./acp.types.ts";
import { isApprovalRefusal } from "./acp-change-approval.service.ts";
import { withApprovedToolUseId } from "./acp-desktop-tools.policy.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * The second pass a refused SDK call gets: one approval card for the call itself, and one retry once the person
 * approves it. The loopback bridge calls `forwardOnce` for every call; `withApprovalRetry` adds the card and the
 * single retry only for an approval-class refusal of a `tools/call`.
 */

function approvedToolUseIdOf(decision: CallApproval): string | undefined {
  if (decision === true || typeof decision === "string") {
    return undefined;
  }
  return decision.toolUseId;
}

function logBridge(bridge: SdkBridgeOptions, line: string): void {
  if (bridge.log === undefined) {
    process.stderr.write(`${line}\n`);
  } else {
    bridge.log(line);
  }
}

/** One forward, or the failure detail; the reply is also `undefined` when Desktop said nothing. */
async function forwardOnce(
  bridge: SdkBridgeOptions,
  serverName: string,
  call: { readonly message: JsonRecord; readonly signal: AbortSignal },
): Promise<JsonRecord | undefined | string> {
  try {
    return await bridge.forward(serverName, call.message, { signal: call.signal });
  } catch (error: unknown) {
    const detail = describeError(error);
    logBridge(bridge, `seatd-pipe: MCP forward to ${serverName} failed: ${detail}`);
    return `MCP forward to ${serverName} failed: ${detail}`;
  }
}

/** What one refused call needs for its second pass: the card, then the one retry. */
interface ApprovalAttempt {
  readonly serverName: string;
  readonly message: JsonRecord;
  readonly method: string | undefined;
  readonly parsed: JsonRecord;
  readonly signal: AbortSignal;
}

/**
 * Desktop refuses an approval-class call nothing approved: present the call's own card once and retry once. Any other
 * reply passes through untouched; a refusal for a call no card covers keeps the refusal.
 */
async function withApprovalRetry(
  reply: JsonRecord | undefined | string,
  bridge: SdkBridgeOptions,
  attempt: ApprovalAttempt,
): Promise<JsonRecord | undefined | string> {
  const { serverName, message, method, parsed, signal } = attempt;
  if (typeof reply === "string" || reply === undefined) {
    return reply;
  }
  const { onApprovalRefusal, isIntendedServer } = bridge;
  if (
    method !== "tools/call" ||
    onApprovalRefusal === undefined ||
    isIntendedServer?.(serverName) !== true ||
    !isApprovalRefusal(reply)
  ) {
    return reply;
  }
  const decision = await onApprovalRefusal(serverName, message, { signal });
  if (signal.aborted) {
    return {
      jsonrpc: "2.0",
      id: parsed.id ?? null,
      result: {
        isError: true,
        content: [{ type: "text", text: "Session approval cancelled: the caller disconnected." }],
      },
    };
  }
  if (typeof decision === "string") {
    return {
      jsonrpc: "2.0",
      id: parsed.id ?? null,
      result: {
        isError: true,
        content: [{ type: "text", text: decision }],
      },
    };
  }
  const approved = withApprovedToolUseId(message, approvedToolUseIdOf(decision));
  return forwardOnce(bridge, serverName, { message: approved, signal });
}

export { approvedToolUseIdOf, forwardOnce, logBridge, withApprovalRetry };
