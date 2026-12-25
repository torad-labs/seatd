import type { SeatdClient } from "@seatd/client/seatd-client";
import type {
  PipeControlCapability,
  PipeControlCommand,
  PipeControlOutcome,
} from "@seatd/protocol/pipe-control-wire";
import { PIPE_CONTROL_CAPABILITY } from "@seatd/protocol/verb-pipe-control";
import {
  CHILD_SEATS_CHANGED_CAPABILITY,
  type PipeInputArguments,
  pipeInputArgumentsOf,
  readPipeInputResult,
} from "@seatd/protocol/verb-pipe-input";
import type { PipeControlRunner } from "./pipe-control.service.ts";
import type { ModelSwitchController, PipeRunDeps, Registration } from "./pipe-run.types.ts";

/*
 * The control commands a seatd hands over on a pipe seat's asks for lines (`pipe-turns.service.ts`). Each runs on its
 * own, so a long switch never holds up the lines or an answer to a question. Its outcome goes to seatd at once on the
 * registration connection, which no ask holds; when that cannot take it, the next ask carries it.
 */

/** What of an ask's loop the control commands read: who to report to, and where an outcome waits for the next ask. */
interface ControlAsking {
  readonly registration: Registration;
  readonly asker: { readonly isStopped: boolean; readonly completedControls: PipeControlOutcome[] };
  readonly program: Pick<ModelSwitchController, "childId" | "cancelScope" | "replacement">;
  readonly pipeControl?: PipeControlRunner | undefined;
}

/** Tells seatd something on the registration connection, outside the asks, and answers whether it took it. */
async function tellSeatd(
  asking: Pick<ControlAsking, "registration" | "program">,
  said: Pick<PipeInputArguments, "controlResult" | "begunMessage">,
): Promise<boolean> {
  const { registration, program } = asking;
  const { client, plan } = registration;
  // Only a daemon that sends control commands reads a report: one without would hold the call as a poll.
  if (client !== undefined && client.failure === undefined && client.hasCapability(PIPE_CONTROL_CAPABILITY)) {
    const sent = await client.call("pipeInput", {
      args: pipeInputArgumentsOf({
        seat: plan.seat,
        token: plan.token,
        written: undefined,
        childId: program.childId(),
        cancelScope: program.cancelScope(),
        ...(program.replacement !== undefined && { replacement: program.replacement() }),
        ...said,
        isControlReport: true,
      }),
      read: readPipeInputResult,
    });
    return sent.ok;
  }
  return false;
}

async function reportControlOutcome(asking: ControlAsking, outcome: PipeControlOutcome): Promise<void> {
  const { registration, asker } = asking;
  if (asker.isStopped || registration.isDone || registration.isRefused === true) {
    return;
  }
  if (!(await tellSeatd(asking, { controlResult: outcome }))) {
    asker.completedControls.push(outcome);
  }
}

/** Runs a command seatd handed over, if any, and reports how it ended; the ask that brought it goes on at once. */
function launchControlCommand(
  deps: Pick<PipeRunDeps, "err" | "runManagedControl">,
  asking: ControlAsking,
  command: PipeControlCommand | undefined,
): void {
  const runner = asking.pipeControl;
  if (runner === undefined || command === undefined) {
    return;
  }
  const executing = deps.runManagedControl?.(command, runner) ?? runner.execute(command);
  void executing
    .then((outcome) => reportControlOutcome(asking, outcome))
    .catch((error: unknown) => {
      deps.err(`seatd-pipe: control command ${command.kind} failed: ${String(error)}`);
      return reportControlOutcome(asking, {
        id: command.id,
        ok: false,
        reason: String(error),
        errorKind: "refused",
      });
    })
    .catch((error: unknown) => {
      deps.err(`seatd-pipe: reporting control outcome failed: ${String(error)}`);
    });
}

/**
 * What a poll tells seatd of control: nothing to one that sends no control commands, which would not read it. The ask
 * asks for news of the program's seats when something shows them and the daemon says it tells of them.
 */
function controlFieldsFor(
  client: SeatdClient,
  asking: Pick<ControlAsking, "asker" | "pipeControl"> & { readonly isShowingChildSeats: boolean },
  pending: { readonly controlResult?: PipeControlOutcome | undefined },
): {
  readonly capabilities?: readonly PipeControlCapability[];
  readonly controlResult?: PipeControlOutcome;
} {
  if (!client.hasCapability(PIPE_CONTROL_CAPABILITY)) {
    return {};
  }
  const capabilities = [...(asking.pipeControl?.capabilities() ?? [])];
  if (asking.isShowingChildSeats && client.hasCapability(CHILD_SEATS_CHANGED_CAPABILITY)) {
    capabilities.push("child-seats-changed");
  }
  const controlResult = pending.controlResult ?? asking.asker.completedControls.shift();
  return {
    ...(capabilities.length > 0 && { capabilities }),
    ...(controlResult !== undefined && { controlResult }),
  };
}

export { controlFieldsFor, launchControlCommand, tellSeatd };
