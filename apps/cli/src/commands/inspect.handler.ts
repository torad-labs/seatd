import { changedScopeFields } from "@seatd/protocol/changed-scope";
import { isolationFields } from "@seatd/protocol/isolation-summary";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { classificationWireOf } from "@seatd/protocol/seat-classification";
import type { ReadScreenResult } from "@seatd/protocol/verb-results-seat-input";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { readSeatInfoResult, type SeatInfoResult } from "@seatd/protocol/verb-seat-info";
import {
  readSeatProcessCheckResult,
  type SeatProcessCheckResult,
} from "@seatd/protocol/verb-seat-process-check";
import { readStyledScreenResult, type StyledScreenResult } from "@seatd/protocol/verb-styled-screen";
import type { WhoamiResult } from "@seatd/protocol/verb-whoami";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { reportOutcome, type View, viewOf } from "../cli/report.service.ts";
import { launchWire, readScreenWire, statusWire, whoamiWire } from "../cli/wire-json.policy.ts";
import { seatInfoBlock, seatProcessCheckBlock, whoamiBlock } from "../views/seat-facts-view.policy.ts";
import { statusBlock } from "../views/status-view.policy.ts";

/** A screen as the command prints it: the frame itself, or a note on stderr that it is as the caller has it. */
function readScreenView(result: ReadScreenResult): View {
  if ("frame" in result) {
    return viewOf({ wire: readScreenWire(result), out: [result.frame] });
  }
  return { wire: readScreenWire(result), out: [], err: [`unchanged ${result.hash}`] };
}

/** `status`: what the daemon sees of one seat, each part naming its source. */
export async function statusCommand(command: CommandOf<"status">, context: CommandContext): Promise<number> {
  const outcome = await context.client.status(command.seat);
  return reportOutcome(context.report, {
    outcome,
    view: (result: StatusResult) =>
      viewOf({
        wire: statusWire(result),
        out: statusBlock(result, context.report.looks.out, { now: Date.now() }),
      }),
  });
}

/**
 * `readScreen`: the seat's current screen, printed as the frame itself. Given a hash the screen still
 * has, the answer is that nothing changed, which a person is told on stderr.
 */
export async function readScreenCommand(
  command: CommandOf<"readScreen">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.readScreen(command.seat, command.sinceHash);
  return reportOutcome(context.report, {
    outcome,
    view: readScreenView,
  });
}

/** Styled prompt evidence stays intact; JSON also carries the corresponding plain-frame identity. */
export async function readStyledScreenCommand(
  command: CommandOf<"readStyledScreen">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.call("readStyledScreen", {
    args: { seat: command.seat },
    read: readStyledScreenResult,
  });
  return reportOutcome(context.report, {
    outcome,
    view: (result: StyledScreenResult) =>
      viewOf({ wire: { text: result.text, hash: result.hash }, out: [result.text] }),
  });
}

/** Process and viewer identity let callers retain their attached-terminal and target checks. */
export async function seatInfoCommand(
  command: CommandOf<"seatInfo">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.call("seatInfo", {
    args: { seat: command.seat },
    read: readSeatInfoResult,
  });
  return reportOutcome(context.report, {
    outcome,
    view: (result: SeatInfoResult): View => {
      let foreground: { pid: number; command: string } | null = null;
      if (result.foreground !== undefined) {
        foreground = { pid: result.foreground.pid, command: result.foreground.command };
      }
      let wire: JsonObject = {
        seat: result.seat,
        state: result.state,
        pid: result.pid ?? null,
        exitCode: result.exitCode ?? null,
        signal: result.signal ?? null,
        foreground,
        viewers: result.viewers,
        remainsOnExit: result.isRetainedOnExit,
        outputLog: result.outputLog ?? null,
        ...isolationFields(result.isolation),
        launch: launchWire(result.launch),
      };
      if (result.hostSession !== undefined) {
        // The Claude Desktop session that started a pipe seat, as the daemon appends it (docs/architecture.md).
        wire = { ...wire, hostSession: result.hostSession };
      }
      wire = { ...wire, ...classificationWireOf(result), ...changedScopeFields(result) };
      return viewOf({ wire, out: seatInfoBlock(result, Date.now()) });
    },
  });
}

/** One bounded PID/start-ticks membership observation for bridge wrappers; an observational false still exits successfully. */
export async function seatProcessCheckCommand(
  command: CommandOf<"seatProcessCheck">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.call("seatProcessCheck", {
    args: { seat: command.seat, pid: command.pid, procStart: command.procStart },
    read: readSeatProcessCheckResult,
  });
  return reportOutcome(context.report, {
    outcome,
    view: (result: SeatProcessCheckResult): View =>
      viewOf({
        wire: {
          seat: result.seat,
          pid: result.pid,
          procStart: result.procStart,
          state: result.state,
          isForeground: result.isForeground ?? null,
        },
        out: seatProcessCheckBlock(result),
      }),
  });
}

/** `whoami`: who the token says you are. */
export async function whoamiCommand(context: CommandContext): Promise<number> {
  const outcome = await context.client.whoami();
  return reportOutcome(context.report, {
    outcome,
    view: (result: WhoamiResult) =>
      viewOf({ wire: whoamiWire(result), out: whoamiBlock(result, context.report.looks.out) }),
  });
}
