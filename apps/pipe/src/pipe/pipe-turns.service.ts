import type { SeatdClient } from "@seatd/client/seatd-client";
import {
  PIPE_INPUT_CAPABILITY,
  pipeInputArgumentsOf,
  readPipeInputResult,
} from "@seatd/protocol/verb-pipe-input";
import { RECONNECT_MS } from "./pipe-registration.service.ts";
import type { Relay } from "./pipe-relay.service.ts";
import type { ModelSwitchController, PipeRunDeps, Registration } from "./pipe-run.types.ts";

/*
 * A relayed pipe seat's lines from seatd (32-pipe-seats.md): while the program runs, the launcher asks seatd for the
 * next line, puts it in between its caller's lines, and says it wrote it on its next ask. A connection that ends, as
 * at a restart of seatd, is made again, and the line written last is said again on it, so seatd hears of it.
 */

/** The connection the launcher asks for lines on, and whether it has stopped asking. */
interface Asker {
  client: SeatdClient | undefined;
  isStopped: boolean;
}

/** A connection that is up, a new one when the last went away; undefined once it stopped asking. */
async function connectionOf(
  deps: PipeRunDeps,
  registration: Registration,
  asker: Asker,
): Promise<SeatdClient | undefined> {
  if (asker.isStopped) {
    return undefined;
  }
  if (asker.client !== undefined && asker.client.failure === undefined) {
    return asker.client;
  }
  asker.client?.close();
  asker.client = undefined;
  const connected = await deps.connect(registration.root);
  if (!connected.ok) {
    await deps.sleep(RECONNECT_MS);
    return await connectionOf(deps, registration, asker);
  }
  asker.client = connected.value;
  if (asker.isStopped) {
    connected.value.close();
    return undefined;
  }
  return asker.client;
}

interface Asking {
  readonly registration: Registration;
  readonly relay: Relay;
  readonly asker: Asker;
  readonly program: Pick<ModelSwitchController, "childId" | "cancelScope">;
}

/** Asks for and puts in seatd's lines until the program ends, its input closes, or seatd sends none. */
async function askForLines(deps: PipeRunDeps, asking: Asking, written: string | undefined): Promise<void> {
  const { registration, relay, asker, program } = asking;
  const { plan } = registration;
  // A closed input takes no line, so none is asked for that would be handed over and never written.
  if (!relay.isOpen()) {
    return;
  }
  const client = await connectionOf(deps, registration, asker);
  if (client === undefined) {
    return;
  }
  if (!client.hasCapability(PIPE_INPUT_CAPABILITY)) {
    deps.err(
      `seatd-pipe: this seatd sends no lines to pipe seats; seat ${plan.seat} carries its caller's alone`,
    );
    return;
  }
  const childId = program.childId();
  const cancelScope = program.cancelScope();
  const asked = await client.call("pipeInput", {
    args: pipeInputArgumentsOf({ seat: plan.seat, token: plan.token, written, childId, cancelScope }),
    read: readPipeInputResult,
  });
  if (!asked.ok) {
    // The line written last is said again on the next connection, so seatd hears of it.
    await deps.sleep(RECONNECT_MS);
    await askForLines(deps, asking, written);
    return;
  }
  const { next } = asked.value;
  if (next === undefined) {
    await askForLines(deps, asking, undefined);
    return;
  }
  const insertion = await relay.insert(
    next.line,
    (): boolean => next.isPinned !== true || childId === program.childId(),
  );
  if (insertion === "written") {
    await askForLines(deps, asking, next.id);
    return;
  }
  if (insertion === "unwritten" || insertion === "replaced") {
    // The target closed or changed before this line could go in; acknowledge that none was written.
    await client.call("pipeInput", {
      args: pipeInputArgumentsOf({
        seat: plan.seat,
        token: plan.token,
        written: undefined,
        unwritten: next.id,
        childId: program.childId(),
        cancelScope: program.cancelScope(),
      }),
      read: readPipeInputResult,
    });
    if (insertion === "replaced") {
      await askForLines(deps, asking, undefined);
    }
  }
  // An uncertain line may have reached the program in part, so nothing is said of it and seatd counts it unconfirmed.
}

/**
 * Asks seatd for lines on a connection of the launcher's own, since seatd answers one request of a connection at a
 * time and an ask is held until there is a line: on the connection that holds the seat it would hold the exit's
 * report up behind it. Answers what stops it, once the program has ended.
 */
function carryTurns(deps: PipeRunDeps, input: Omit<Asking, "asker">): () => void {
  const asker: Asker = { client: undefined, isStopped: false };
  void askForLines(deps, { ...input, asker }, undefined)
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
