import { type ClientFailure, describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type {
  PipeControlCapability,
  PipeControlCommand,
  PipeControlOutcome,
} from "@seatd/protocol/pipe-control-wire";
import { PIPE_CONTROL_CAPABILITY } from "@seatd/protocol/verb-pipe-control";
import {
  PIPE_INPUT_CAPABILITY,
  pipeInputArgumentsOf,
  readPipeInputResult,
} from "@seatd/protocol/verb-pipe-input";
import type { PipeControlRunner } from "./pipe-control.service.ts";
import { RECONNECT_MS } from "./pipe-registration.service.ts";
import type { Relay } from "./pipe-relay.service.ts";
import type { ModelSwitchController, PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { type LoopStep, runUntilDone } from "./pipe-stream-drain.service.ts";

/*
 * A relayed pipe seat's lines and control commands from seatd (32-pipe-seats.md): while the program runs,
 * the launcher asks seatd for the next line or control command, delivers user lines between caller lines,
 * executes control commands asynchronously so long-running switches never block turn polling or
 * AskUserQuestion answers, and reports control outcomes immediately over the registration connection.
 */

const UNWRITTEN_ACK_ATTEMPTS = 3;

interface Asker {
  client: SeatdClient | undefined;
  isStopped: boolean;
  readonly completedControls: PipeControlOutcome[];
}

interface PendingAck {
  readonly written: string | undefined;
  readonly unwritten: string | undefined;
  readonly controlResult?: PipeControlOutcome | undefined;
}

const NO_ACK: PendingAck = { written: undefined, unwritten: undefined };

function isTransientPipeInputFailure(failure: ClientFailure, registration: Registration): boolean {
  if (registration.isDone || registration.isRefused === true) {
    return false;
  }
  if (failure.kind !== "refused") {
    return true;
  }
  if (
    failure.error === ERROR_CODE.backendDenied &&
    (failure.reason === REFUSAL_REASON.quiesced || failure.reason === "daemon shutting down")
  ) {
    return true;
  }
  if (failure.error === ERROR_CODE.principalDenied && failure.reason === REFUSAL_REASON.invalidToken) {
    return true;
  }
  return failure.error === ERROR_CODE.unknownSeat;
}

function isStoppedOrAbandoned(asker: Asker, registration: Registration): boolean {
  return asker.isStopped || registration.isDone || registration.isRefused === true;
}

async function connectionOf(
  deps: PipeRunDeps,
  registration: Registration,
  asker: Asker,
): Promise<SeatdClient | undefined> {
  let found: SeatdClient | undefined;
  await runUntilDone(undefined, async (): Promise<LoopStep<undefined>> => {
    if (isStoppedOrAbandoned(asker, registration)) {
      return { kind: "done" };
    }
    if (asker.client !== undefined && asker.client.failure === undefined) {
      found = asker.client;
      return { kind: "done" };
    }
    asker.client?.close();
    asker.client = undefined;
    const connected = await deps.connect(registration.root);
    if (!connected.ok) {
      await deps.sleep(RECONNECT_MS);
      return { kind: "continue", next: undefined };
    }
    if (isStoppedOrAbandoned(asker, registration)) {
      connected.value.close();
      return { kind: "done" };
    }
    asker.client = connected.value;
    found = connected.value;
    return { kind: "done" };
  });
  return found;
}

interface Asking {
  readonly registration: Registration;
  readonly relay: Relay;
  readonly asker: Asker;
  readonly program: Pick<ModelSwitchController, "childId" | "cancelScope">;
  readonly pipeControl?: PipeControlRunner | undefined;
}

async function reportControlOutcome(asking: Asking, outcome: PipeControlOutcome): Promise<void> {
  const { registration, asker, program } = asking;
  if (isStoppedOrAbandoned(asker, registration)) {
    return;
  }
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
        controlResult: outcome,
        isControlReport: true,
      }),
      read: readPipeInputResult,
    });
    if (sent.ok) {
      return;
    }
  }
  asker.completedControls.push(outcome);
}

function launchControlCommand(deps: PipeRunDeps, asking: Asking, command: PipeControlCommand): void {
  const runner = asking.pipeControl;
  if (runner === undefined) {
    return;
  }
  void runner
    .execute(command)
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

async function acknowledgeUnwritten(deps: PipeRunDeps, asking: Asking, unwrittenId: string): Promise<void> {
  const { registration, asker, program } = asking;
  const { plan } = registration;
  await runUntilDone(0, async (attempt: number): Promise<LoopStep<number>> => {
    if (attempt >= UNWRITTEN_ACK_ATTEMPTS || asker.isStopped) {
      return { kind: "done" };
    }
    const client = await connectionOf(deps, registration, asker);
    if (client === undefined || !client.hasCapability(PIPE_INPUT_CAPABILITY)) {
      return { kind: "done" };
    }
    const acked = await client.call("pipeInput", {
      args: pipeInputArgumentsOf({
        seat: plan.seat,
        token: plan.token,
        written: undefined,
        unwritten: unwrittenId,
        childId: program.childId(),
        cancelScope: program.cancelScope(),
      }),
      read: readPipeInputResult,
    });
    if (acked.ok || !isTransientPipeInputFailure(acked.error, registration)) {
      return { kind: "done" };
    }
    await deps.sleep(RECONNECT_MS);
    return { kind: "continue", next: attempt + 1 };
  });
}

/** What a poll tells seatd of control: nothing to one that sends no control commands, which would not read it. */
function controlFieldsFor(
  client: SeatdClient,
  asking: Pick<Asking, "asker" | "pipeControl">,
  pendingAck: PendingAck,
): {
  readonly capabilities?: readonly PipeControlCapability[];
  readonly controlResult?: PipeControlOutcome;
} {
  if (!client.hasCapability(PIPE_CONTROL_CAPABILITY)) {
    return {};
  }
  const capabilities = asking.pipeControl?.capabilities() ?? [];
  const controlResult = pendingAck.controlResult ?? asking.asker.completedControls.shift();
  return {
    ...(capabilities.length > 0 && { capabilities }),
    ...(controlResult !== undefined && { controlResult }),
  };
}

async function pollOneTurn(
  deps: PipeRunDeps,
  asking: Asking,
  pendingAck: PendingAck,
): Promise<LoopStep<PendingAck>> {
  const { registration, relay, asker, program } = asking;
  const { plan } = registration;
  if (!relay.isOpen() || asker.isStopped || registration.isDone || registration.isRefused === true) {
    return { kind: "done" };
  }
  const client = await connectionOf(deps, registration, asker);
  if (client === undefined) {
    return { kind: "done" };
  }
  if (!client.hasCapability(PIPE_INPUT_CAPABILITY)) {
    deps.err(
      `seatd-pipe: this seatd sends no lines to pipe seats; seat ${plan.seat} carries its caller's alone`,
    );
    return { kind: "done" };
  }
  const childId = program.childId();
  const cancelScope = program.cancelScope();
  const toldOfControl = controlFieldsFor(client, asking, pendingAck);
  const { controlResult } = toldOfControl;
  const asked = await client.call("pipeInput", {
    args: pipeInputArgumentsOf({
      seat: plan.seat,
      token: plan.token,
      written: pendingAck.written,
      unwritten: pendingAck.unwritten,
      childId,
      cancelScope,
      ...toldOfControl,
    }),
    read: readPipeInputResult,
  });
  if (!asked.ok) {
    if (isStoppedOrAbandoned(asker, registration)) {
      return { kind: "done" };
    }
    if (!isTransientPipeInputFailure(asked.error, registration)) {
      deps.err(`seatd-pipe: seat ${plan.seat} stopped asking for lines: ${describeFailure(asked.error)}`);
      return { kind: "done" };
    }
    await deps.sleep(RECONNECT_MS);
    return { kind: "continue", next: { ...pendingAck, controlResult } };
  }
  const { next, control } = asked.value;
  if (control !== undefined) {
    launchControlCommand(deps, asking, control);
  }
  if (next === undefined) {
    return { kind: "continue", next: NO_ACK };
  }
  const insertion = await relay.insert(
    next.line,
    (): boolean => next.isPinned !== true || childId === program.childId(),
  );
  if (insertion === "written") {
    return { kind: "continue", next: { written: next.id, unwritten: undefined } };
  }
  if (insertion === "replaced") {
    return { kind: "continue", next: { written: undefined, unwritten: next.id } };
  }
  if (insertion === "unwritten") {
    await acknowledgeUnwritten(deps, asking, next.id);
  }
  return { kind: "done" };
}

async function askForLines(deps: PipeRunDeps, asking: Asking): Promise<void> {
  await runUntilDone(NO_ACK, (pendingAck) => pollOneTurn(deps, asking, pendingAck));
}

function carryTurns(deps: PipeRunDeps, input: Omit<Asking, "asker">): () => void {
  const asker: Asker = { client: undefined, isStopped: false, completedControls: [] };
  void askForLines(deps, { ...input, asker })
    .finally(() => {
      asker.client?.close();
    })
    .catch((error: unknown) => {
      deps.err(`seatd-pipe: seat ${input.registration.plan.seat} turn carry failed: ${String(error)}`);
    });
  return (): void => {
    asker.isStopped = true;
    asker.client?.close();
  };
}

function startRelay(deps: PipeRunDeps, relay: Relay): void {
  relay.pump(deps.callerInput()).catch((error: unknown) => {
    deps.err(`seatd-pipe: the program's input closed: ${String(error)}`);
  });
}

export { carryTurns, startRelay };
