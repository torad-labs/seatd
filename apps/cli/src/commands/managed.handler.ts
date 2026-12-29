import type { ClientFailure } from "@seatd/client/client-failure";
import { managed } from "@seatd/client/seatd-client";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import {
  type ManagedLaunch,
  type ManagedReply,
  type ManagedRequest,
  parseManagedRequest,
} from "@seatd/protocol/managed-pipes";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import type { CommandContext } from "../cli/command-context.types.ts";
import { commandInput } from "../cli/command-input.policy.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { type CliFailure, EXIT_CODE, failureOf, usageFailure } from "../cli/exit-codes.policy.ts";
import { printOut, reportFailure, reportOutcome, type View, viewOf } from "../cli/report.service.ts";

/** How long a wait leaves between two askings. */
const POLL_MS = 100;
/** The states a launch never leaves for `ready`. */
const ENDED: ReadonlySet<string> = new Set(["failed", "exited", "settled"]);

/** The requests whose answer is a launch's receipt, which `--wait-ready` goes with. */
type ReceiptRequest = Extract<ManagedRequest, { readonly op: "launch" | "inspect" }>;
type RetireRequest = Extract<ManagedRequest, { readonly op: "retire" }>;
/** A launch's receipt. The answer to the launch itself may also say what it ended to take its session. */
type Receipt = Result<ManagedReply<"launch">, ClientFailure>;

/** The reply as the one line it is printed as, and as the value `--json` wraps. */
function replyView(reply: ManagedReply): View {
  const line = JSON.stringify(reply);
  const wire: JsonValue = JSON.parse(line);
  return viewOf({ wire, out: [line] });
}

/** Ready is more than the word: the receipt names the episode, child and generation an action takes. */
function isReady(receipt: ManagedLaunch): boolean {
  return (
    receipt.status === "ready" &&
    receipt.episode !== undefined &&
    receipt.child !== undefined &&
    receipt.generation !== undefined
  );
}

/**
 * The receipt once `isOver` says it is what was waited for, asked again after a pause for as long as it is
 * not. A refusal ends the wait at once. There is no deadline: whoever gives up ends the command.
 */
async function awaited(wait: {
  ask(): Promise<Receipt>;
  isOver(receipt: ManagedLaunch): boolean;
  readonly outcome: Receipt;
}): Promise<Receipt> {
  const { outcome } = wait;
  if (!outcome.ok || wait.isOver(outcome.value)) {
    return outcome;
  }
  await Bun.sleep(POLL_MS);
  return awaited({ ...wait, outcome: await wait.ask() });
}

function endedFailure(receipt: ManagedLaunch): CliFailure {
  let reason = `${receipt.launchKey} is ${receipt.status} and never became ready`;
  if (receipt.reason !== undefined) {
    reason = `${reason}: ${receipt.reason}`;
  }
  return { exitCode: EXIT_CODE.refused, error: "LAUNCH_ENDED", reason };
}

/** The last receipt, with what the launch's own answer said it ended: no later inspect says that again. */
function carried(first: Receipt, last: Receipt): Receipt {
  if (!(first.ok && last.ok) || first.value.tookOver === undefined) {
    return last;
  }
  return ok({ ...last.value, tookOver: first.value.tookOver });
}

/** A failure beside a receipt that still has something to say: the receipt is printed too, as the `--json` result. */
function reportBeside(context: CommandContext, receipt: ManagedReply<"launch">, failure: CliFailure): number {
  const view = replyView(receipt);
  if (!context.report.isJson) {
    for (const line of view.out) {
      printOut(context.report.output, line);
    }
  }
  return reportFailure(context.report, { failure, result: view.wire });
}

/** `--wait-ready`: the last receipt alone is printed, with exit 0 only when it is ready. */
async function reportReady(context: CommandContext, request: ReceiptRequest): Promise<number> {
  const first: Receipt = await managed(context.client, request);
  const last = await awaited({
    ask: () => managed(context.client, { op: "inspect", launchKey: request.launchKey }),
    isOver: (receipt: ManagedLaunch) => isReady(receipt) || ENDED.has(receipt.status),
    outcome: first,
  });
  if (first.ok && !last.ok && first.value.tookOver !== undefined) {
    // The launch ended a holder, and no later asking says so again: its answer is printed beside the failure.
    return reportBeside(context, first.value, failureOf(last.error));
  }
  const outcome = carried(first, last);
  if (!outcome.ok || isReady(outcome.value)) {
    return reportOutcome(context.report, { outcome, view: replyView });
  }
  return reportBeside(context, outcome.value, endedFailure(outcome.value));
}

/** `--wait-settled`: the same retire is asked until its receipt is settled, and that one alone is printed. */
async function reportSettled(context: CommandContext, request: RetireRequest): Promise<number> {
  const ask = (): Promise<Receipt> => managed(context.client, request);
  const outcome = await awaited({
    ask,
    isOver: (receipt: ManagedLaunch) => receipt.status === "settled",
    outcome: await ask(),
  });
  return reportOutcome(context.report, { outcome, view: replyView });
}

/** A wait and the request it was given with: the request's own wait, or why the two do not go together. */
function reportWaited(
  context: CommandContext,
  wait: "ready" | "settled",
  asked: ManagedRequest,
): Promise<number> | number {
  if (wait === "settled") {
    if (asked.op === "retire") {
      return reportSettled(context, asked);
    }
    return reportFailure(context.report, {
      failure: usageFailure(`--wait-settled goes with a retire request, not ${asked.op}`),
    });
  }
  if (asked.op === "launch" || asked.op === "inspect") {
    return reportReady(context, asked);
  }
  return reportFailure(context.report, {
    failure: usageFailure(`--wait-ready goes with a launch or an inspect request, not ${asked.op}`),
  });
}

/**
 * `seatd managed [--wait-ready | --wait-settled] < request.json`: one managed-session request, read from
 * standard input and checked by the protocol's own reader, is sent as the token in the root says, and the
 * daemon's reply is printed as one line.
 */
export async function managedCommand(
  command: CommandOf<"managed">,
  context: CommandContext,
): Promise<number> {
  if (context.environment.isStdinTty) {
    return reportFailure(context.report, {
      failure: usageFailure("pipe one managed request, a JSON object, on stdin"),
    });
  }
  const input = commandInput(await context.environment.readStdin());
  if (!input.ok) {
    return reportFailure(context.report, { failure: usageFailure(input.error) });
  }
  const request = parseManagedRequest(input.value);
  if (!request.ok) {
    return reportFailure(context.report, { failure: usageFailure(request.error.reason) });
  }
  if (command.wait === undefined) {
    const outcome = await managed(context.client, request.value);
    return reportOutcome(context.report, { outcome, view: replyView });
  }
  return await reportWaited(context, command.wait, request.value);
}
