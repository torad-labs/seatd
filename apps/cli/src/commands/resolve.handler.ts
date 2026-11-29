import type {
  ResolveRefusal,
  ResolveSessionResult,
  SessionResolution,
} from "@seatd/protocol/verb-resolve-session";
import { resolveSessionJson } from "@seatd/protocol/verb-resolve-session";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { type CliFailure, EXIT_CODE, failureOf } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";
import type { Field } from "../style/blocks.policy.ts";
import { actionBlock, named, textField } from "../views/action-view.policy.ts";

/*
 * `seatd resolve`: a session reference turned into the live seat that runs it, its run and its inbox socket
 * (35-durable-turn-inbox.md sections 6.8 and 8). `--json` writes the daemon's reply as it is. A reference no live
 * seat answers is a refusal by name: 3 when no seat runs it, 4 when one does and gives no socket or the fields
 * disagree. Nothing is typed anywhere, whatever the answer.
 */

/** The refusals that say no live seat of this daemon is the one asked for. */
const NO_SEAT_REFUSALS: ReadonlySet<string> = new Set([
  "session-not-held",
  "no-such-seat",
  "no-such-desktop-session",
]);

function refusalOf(refusal: ResolveRefusal): CliFailure {
  let reason = `the reference resolves to no seat: ${refusal.reason}`;
  if (refusal.reason === "session-not-held") {
    reason = "no live seat of this daemon runs that session; seatd has no way into it";
  } else if (refusal.seat !== undefined) {
    reason = `${refusal.seat.name} takes no turn through the inbox (${refusal.detail ?? "no detail"})`;
  }
  let exitCode: number = EXIT_CODE.refused;
  if (NO_SEAT_REFUSALS.has(refusal.reason)) {
    exitCode = EXIT_CODE.unknown;
  }
  return { exitCode, error: refusal.reason, reason };
}

function fieldsOf(resolved: SessionResolution): readonly Field[] {
  const fields: Field[] = [
    textField("run", String(resolved.run)),
    textField("io", resolved.io),
    textField("inbox", resolved.inbox),
  ];
  if (resolved.name !== resolved.seat) {
    fields.unshift(textField("launched as", resolved.seat));
  }
  if (resolved.desktopId !== undefined) {
    fields.push(textField("desktop", resolved.desktopId));
  }
  if (resolved.sessionId !== undefined) {
    fields.push(textField("session", resolved.sessionId));
  }
  return fields;
}

function reportResolution(context: CommandContext, result: ResolveSessionResult): number {
  const wire = resolveSessionJson(result);
  if (result.kind === "refused") {
    return reportFailure(context.report, { failure: refusalOf(result), result: wire });
  }
  const out = actionBlock({
    look: context.report.looks.out,
    text: ["resolved to ", named(result.name)],
    fields: fieldsOf(result),
  });
  return reportSuccess(context.report, viewOf({ wire, out }));
}

export async function resolveCommand(
  command: CommandOf<"resolve">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.resolveSession(command.ref);
  if (!outcome.ok) {
    return reportFailure(context.report, { failure: failureOf(outcome.error) });
  }
  return reportResolution(context, outcome.value);
}
