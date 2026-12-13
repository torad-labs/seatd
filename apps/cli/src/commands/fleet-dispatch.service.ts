import { type FleetRequest, type FleetTask, readFleetReply } from "@seatd/protocol/fleet";
import type { CommandContext } from "../cli/command-context.types.ts";
import { EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { type ReportContext, reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";

function receipt(report: ReportContext, task: FleetTask, messageId: string): number {
  const { id, attempt, seatId, deliveryState: state } = task;
  const result = { id, attempt, seatId, messageId, state: state ?? "unknown", isLinkConfirmed: true };
  const label = `${id}#${attempt} · ${seatId} · message ${messageId} (${state})`;
  if (state === undefined || !["queued", "actuating", "actuated", "confirmed"].includes(state)) {
    let error = "DELIVERY_UNSETTLED";
    if (state === "failed") {
      error = "DELIVERY_FAILED";
    } else if (state === "unverifiable") {
      error = "DELIVERY_UNVERIFIABLE";
    }
    return reportFailure(report, {
      failure: {
        error,
        exitCode: EXIT_CODE.deliveryFailed,
        reason: `${label}: linked; delivery not confirmed`,
      },
      result,
    });
  }
  let verdict = "linked; delivery not yet confirmed";
  if (state === "confirmed") {
    verdict = "linked; delivery confirmed";
  }
  return reportSuccess(report, viewOf({ wire: result, out: [`${label}: ${verdict}`] }));
}

export async function dispatchFleet(
  input: Extract<FleetRequest, { action: "dispatch" }>,
  context: CommandContext,
): Promise<number> {
  const { client, report } = context;
  const reply = await client.call("fleet", { args: input, read: readFleetReply });
  if (!reply.ok) {
    const failure = failureOf(reply.error);
    if (reply.error.kind === "refused") {
      return reportFailure(report, { failure });
    }
    return reportFailure(report, {
      failure: {
        ...failure,
        reason: "outbox acceptance is unknown",
        hint: "Repeat dispatch with the same task, attempt and brief. Do not send a separate message.",
      },
    });
  }
  const value: { readonly task: FleetTask } | { readonly cursor: string } = reply.value;
  if (
    "task" in value &&
    value.task.id === input.id &&
    value.task.attempt === input.attempt &&
    typeof value.task.messageId === "string"
  ) {
    return receipt(report, value.task, value.task.messageId);
  }
  return reportFailure(report, {
    failure: { exitCode: EXIT_CODE.refused, error: "BACKEND_DENIED", reason: "invalid dispatch receipt" },
  });
}
