import { type ClientFailure, describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import {
  PIPE_INPUT_CAPABILITY,
  type PipeLine,
  pipeInputArgumentsOf,
  readPipeInputResult,
} from "@seatd/protocol/verb-pipe-input";
import type { ChildSeatNews } from "./pipe-child-seats.types.ts";
import type { PipeControlRunner } from "./pipe-control.service.ts";
import { isTransientDisconnect } from "./pipe-exit-report.service.ts";
import { RECONNECT_MS } from "./pipe-registration.service.ts";
import type { Insertion, Relay } from "./pipe-relay.service.ts";
import type { ModelSwitchController, PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { type LoopStep, runUntilDone } from "./pipe-stream-drain.service.ts";
import { controlFieldsFor, launchControlCommand } from "./pipe-turns-control.service.ts";
import { hearNewsOn } from "./pipe-turns-news.service.ts";

/*
 * A relayed pipe seat's lines from seatd (docs/architecture.md): while the program runs, the launcher asks seatd for the
 * next line, puts it in between its caller's lines, and says it wrote it on its next ask; a line that cannot go now is
 * handed back on the next ask with why, and the launcher goes on asking. A connection that ends, as at a restart of
 * seatd, is made again, and any pending written/unwritten ack is carried over so seatd hears of it. Permanent refusals
 * stop polling instead of spinning.
 * A seatd that sends control commands hands them over on the same asks (`pipe-turns-control.service.ts`).
 */

const UNWRITTEN_ACK_ATTEMPTS = 3;

/** The connection the launcher asks for lines on, and whether it has stopped asking. */
interface Asker {
  client: SeatdClient | undefined;
  /** The connection whose asks last carried the daemon's news of child seats; a new one knows none of it. */
  newsClient: SeatdClient | undefined;
  isStopped: boolean;
  readonly completedControls: PipeControlOutcome[];
}

interface PendingAck {
  readonly written: string | undefined;
  readonly unwritten: string | undefined;
  /** Why `unwritten` was handed back; absent when the input closed or the program it was for was replaced. */
  readonly unwrittenReason?: string | undefined;
  readonly controlResult?: PipeControlOutcome | undefined;
}

const NO_ACK: PendingAck = { written: undefined, unwritten: undefined };

/**
 * Whether a `pipeInput` failure may clear on a new connection, or once seatd finishes restarting or re-adopting the
 * seat.
 */
function isTransientPipeInputFailure(failure: ClientFailure, registration: Registration): boolean {
  if (registration.isDone || registration.isRefused === true) {
    return false;
  }
  if (failure.kind !== "refused" || isTransientDisconnect(failure)) {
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

/** A connection that is up, a new one when the last went away; undefined once it stopped asking. */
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
  readonly program: Pick<ModelSwitchController, "childId" | "cancelScope" | "replacement">;
  readonly pipeControl?: PipeControlRunner | undefined;
  /** What shows the program's seats as tasks, told of the daemon's news of them on these asks. */
  readonly childSeats?: ChildSeatNews | undefined;
  /** Told of each of seatd's lines before it goes in. */
  onLineGiven?(line: string): void;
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
        ...(program.replacement !== undefined && { replacement: program.replacement() }),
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

/** After an ask seatd did not answer: stop, or ask again later with what this one had to say. */
async function afterFailedAsk(
  deps: PipeRunDeps,
  asking: Asking,
  failed: { readonly failure: ClientFailure; readonly unsent: PendingAck },
): Promise<LoopStep<PendingAck>> {
  const { registration, asker } = asking;
  if (isStoppedOrAbandoned(asker, registration)) {
    return { kind: "done" };
  }
  if (!isTransientPipeInputFailure(failed.failure, registration)) {
    deps.err(
      `seatd-pipe: seat ${registration.plan.seat} stopped asking for lines: ${describeFailure(failed.failure)}`,
    );
    return { kind: "done" };
  }
  // Any pending written/unwritten ack, and any control outcome, is said again on the next attempt so seatd hears of it.
  await deps.sleep(RECONNECT_MS);
  const { written, unwritten, unwrittenReason, controlResult } = failed.unsent;
  return { kind: "continue", next: { written, unwritten, unwrittenReason, controlResult } };
}

async function pollOneTurn(
  deps: PipeRunDeps,
  asking: Asking,
  pendingAck: PendingAck,
): Promise<LoopStep<PendingAck>> {
  const { registration, relay, asker, program } = asking;
  const { plan } = registration;
  // A closed input takes no line, so none is asked for that would be handed over and never written.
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
  const replacement = program.replacement?.();
  const toldOfControl = controlFieldsFor(
    client,
    { ...asking, isShowingChildSeats: asking.childSeats !== undefined },
    pendingAck,
  );
  // News is heard only while an ask that asks for it is out: from here until it fails or brings a line to put in.
  hearNewsOn(asking, client, toldOfControl.capabilities?.includes("child-seats-changed") === true);
  const asked = await client.call("pipeInput", {
    args: pipeInputArgumentsOf({
      seat: plan.seat,
      token: plan.token,
      written: pendingAck.written,
      unwritten: pendingAck.unwritten,
      unwrittenReason: pendingAck.unwrittenReason,
      childId,
      cancelScope,
      ...(replacement !== undefined && { replacement }),
      ...toldOfControl,
    }),
    read: readPipeInputResult,
  });
  if (!asked.ok) {
    asking.childSeats?.hearsNews(false);
    return afterFailedAsk(deps, asking, {
      failure: asked.error,
      unsent: { ...pendingAck, ...toldOfControl },
    });
  }
  const { next } = asked.value;
  if (asked.value.childSeatsChanged === true) {
    asking.childSeats?.onNews();
  }
  launchControlCommand(deps, asking, asked.value.control);
  if (next === undefined) {
    return { kind: "continue", next: NO_ACK };
  }
  return putIn(deps, asking, { next, childId });
}

/** Puts a line of seatd's in between the caller's, and answers what the next ask says of it. */
async function putIn(
  deps: PipeRunDeps,
  asking: Asking,
  handed: { readonly next: PipeLine; readonly childId: string | undefined },
): Promise<LoopStep<PendingAck>> {
  const { next, childId } = handed;
  // No ask is out while the line goes in, and that can take seconds behind the relay's turn or a control command. The
  // news is not heard then, so the old clock reads the program's seats, and the next ask reads them once more.
  asking.childSeats?.hearsNews(false);
  const isCurrent = (): boolean => next.isPinned !== true || childId === asking.program.childId();
  const offer = { ...next, isCurrent, insert: asking.relay.insertDaemon };
  asking.onLineGiven?.(next.line);
  const insertion = await (deps.putManagedLine?.(offer) ?? asking.relay.insert(next.line, isCurrent));
  return afterInsertion(deps, asking, { id: next.id, insertion });
}

/** What the next ask says of a line put in, or that asking stops. */
async function afterInsertion(
  deps: PipeRunDeps,
  asking: Asking,
  put: { readonly id: string; readonly insertion: Insertion },
): Promise<LoopStep<PendingAck>> {
  const { id, insertion } = put;
  if (insertion === "written") {
    return { kind: "continue", next: { written: id, unwritten: undefined } };
  }
  if (typeof insertion === "object") {
    return {
      kind: "continue",
      next: { written: undefined, unwritten: id, unwrittenReason: insertion.handedBack },
    };
  }
  if (insertion === "replaced") {
    // Carry the unwritten ack into the next poll so neither the ack nor seatd's next line is dropped. That poll names
    // the program that took over, by which seatd tells the line from one whose program's input closed.
    return { kind: "continue", next: { written: undefined, unwritten: id } };
  }
  if (insertion === "unwritten") {
    await acknowledgeUnwritten(deps, asking, id);
  }
  // An uncertain line may have reached the program in part, so nothing is said of it and seatd counts it unconfirmed.
  return { kind: "done" };
}

/** Asks for and puts in seatd's lines until the program ends, its input closes, or seatd refuses for good. */
async function askForLines(deps: PipeRunDeps, asking: Asking): Promise<void> {
  await runUntilDone(NO_ACK, (pendingAck) => pollOneTurn(deps, asking, pendingAck));
}

/**
 * Asks seatd for lines on a connection of the launcher's own, since seatd answers one request of a connection at a
 * time and an ask is held until there is a line: on the connection that holds the seat it would hold the exit's
 * report up behind it. Answers what stops it, once the program has ended.
 */
function carryTurns(deps: PipeRunDeps, input: Omit<Asking, "asker">): () => void {
  const asker: Asker = { client: undefined, newsClient: undefined, isStopped: false, completedControls: [] };
  void askForLines(deps, { ...input, asker })
    .finally(() => {
      // Once no ask carries the news, the program's seats are read on the old clock again.
      input.childSeats?.hearsNews(false);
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

/**
 * Starts carrying the caller's input to a relayed program, and seatd's lines into it once seatd holds the seat. The
 * relay ends when the caller closes its end or the program its input; neither stops the program.
 */
function startRelay(deps: PipeRunDeps, relay: Relay): void {
  relay.pump(deps.callerInput()).catch((error: unknown) => {
    deps.err(`seatd-pipe: the program's input closed: ${String(error)}`);
  });
}

export { carryTurns, startRelay };
