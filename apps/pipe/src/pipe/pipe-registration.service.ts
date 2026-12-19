import { type ClientFailure, describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import { PIPE_SWAP_REPORTS_CAPABILITY, pipeSpawnArgumentsOf } from "@seatd/protocol/verb-pipe-seat";
import {
  type PipeSpawnResult,
  readPipeReportResult,
  readPipeSpawnResult,
} from "@seatd/protocol/verb-pipe-seat-results";
import { isTransientDisconnect, reportFailure } from "./pipe-exit-report.service.ts";
import type { PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { type LoopStep, runUntilDone } from "./pipe-stream-drain.service.ts";

/*
 * A pipe seat's hold on seatd while its program runs (32-pipe-seats.md): the reports of its start and its exit, and
 * the registration again after a restart of seatd, which leaves the program running in its scope but forgets the
 * seat. The program never waits on any of it.
 */

/** seatd's capacity refusal, and the words it gives when only its survivor scan has not answered yet. */
const CAPACITY_REFUSAL = "SEAT_CAPACITY_EXHAUSTED:";
const SURVIVORS_UNKNOWN = "survivor scope count is unknown";
/** How long after a lost connection the launcher looks for seatd again. */
const RECONNECT_MS = 1000;

/**
 * What seatd made of the report that the program started: taken; lost, as when seatd went away, restarted or began to
 * shut down while it was in flight, so the seat is to be registered again once seatd answers; or refused for good.
 */
type StartReport =
  | { readonly kind: "taken" }
  | { readonly kind: "lost"; readonly reason: string }
  | { readonly kind: "refused"; readonly reason: string };

/** Tells seatd the program started, and what became of the report. */
async function reportStart(client: SeatdClient, plan: PipeSpawnResult, pid: number): Promise<StartReport> {
  const reported = await client.call("pipeReport", {
    args: { seat: plan.seat, token: plan.token, event: "started", pid },
    read: readPipeReportResult,
  });
  if (reported.ok) {
    return { kind: "taken" };
  }
  if (isTransientDisconnect(reported.error)) {
    return { kind: "lost", reason: describeFailure(reported.error) };
  }
  return { kind: "refused", reason: reported.error.reason };
}

/** Resolves once the connection has ended: seatd stopped, restarted, or closed it as idle. */
async function endOf(client: SeatdClient): Promise<void> {
  for await (const _event of client.events()) {
    // A pipe seat's connection subscribes to nothing; its stream only ends.
  }
}

type AdoptOutcome = "adopted" | "retry" | "refused";

/**
 * Whether `pipeSpawn` failed transiently while seatd is restarting, stopping, writing host.token, or scanning scopes.
 * A stopping seatd's closed admission passes once the next one serves. Of the capacity refusals only the one an
 * unanswered survivor scan gives clears by itself: a full fleet stays full, and asking again each second only makes
 * seatd scan its scopes each second.
 */
function isTransientAdoptFailure(failure: ClientFailure): boolean {
  if (isTransientDisconnect(failure)) {
    return true;
  }
  if (failure.kind !== "refused") {
    return true;
  }
  if (failure.error === ERROR_CODE.principalDenied && failure.reason === REFUSAL_REASON.invalidToken) {
    return true;
  }
  if (failure.error === ERROR_CODE.backendDenied && failure.reason === REFUSAL_REASON.spawnAdmissionClosed) {
    return true;
  }
  return (
    failure.error === ERROR_CODE.backendDenied &&
    failure.reason.startsWith(CAPACITY_REFUSAL) &&
    failure.reason.includes(SURVIVORS_UNKNOWN)
  );
}

/**
 * Registers the running program again with a seatd that no longer holds its seat, in the group it was first asked
 * for, so its scope's slice and its caps are counted where they were. Retries transient daemon states; stops on permanent refusals.
 */
async function adoptAgain(
  deps: PipeRunDeps,
  registration: Registration,
  client: SeatdClient,
): Promise<AdoptOutcome> {
  if (registration.swapInFlight !== undefined) {
    await registration.swapInFlight;
  }
  if (registration.isDone) {
    return "refused";
  }
  const { plan } = registration;
  const known = await client.identify(plan.token);
  if (known.ok && known.value.seat === plan.seat) {
    // A switch while the connection was down left the daemon with the old pid.
    if (registration.hasReplaced) {
      await reportFailure(client, plan, { kind: "replaced", pid: registration.pid });
    }
    return "adopted";
  }
  if (!known.ok && isTransientDisconnect(known.error)) {
    return "retry";
  }
  let placement = {};
  if (registration.group !== undefined) {
    placement = { group: registration.group };
  }
  const adopted = await client.call("pipeSpawn", {
    args: pipeSpawnArgumentsOf({
      ...placement,
      seat: plan.seat,
      provider: registration.executable,
      workDir: deps.cwd,
      extraArgs: registration.args,
      adopt: { pid: registration.pid, scope: plan.scope, token: plan.token },
      hostSession: registration.hostSession,
    }),
    read: readPipeSpawnResult,
  });
  if (adopted.ok) {
    deps.err(`seatd-pipe: seat ${plan.seat} registered again with seatd`);
    return "adopted";
  }
  if (isTransientAdoptFailure(adopted.error)) {
    if (!registration.isOutageSaid) {
      registration.isOutageSaid = true;
      deps.err(
        `seatd-pipe: seatd is not ready to register seat ${plan.seat} yet (${describeFailure(adopted.error)}); retrying`,
      );
    }
    return "retry";
  }
  deps.err(`seatd-pipe: seatd would not register seat ${plan.seat} again: ${adopted.error.reason}`);
  return "refused";
}

/** One reconnect: a new connection that holds the seat, or undefined to try again, or false to stop trying. */
async function reconnect(
  deps: PipeRunDeps,
  registration: Registration,
): Promise<SeatdClient | undefined | false> {
  await deps.sleep(RECONNECT_MS);
  const connected = await deps.connect(registration.root);
  if (!connected.ok) {
    if (!registration.isOutageSaid) {
      registration.isOutageSaid = true;
      deps.err(
        `seatd-pipe: seatd went away (${connected.error}); seat ${registration.plan.seat} is registered again once it answers`,
      );
    }
    return undefined;
  }
  const client = connected.value;
  if (registration.isDone || !client.hasCapability(PIPE_SWAP_REPORTS_CAPABILITY)) {
    client.close();
    return false;
  }
  const outcome = await adoptAgain(deps, registration, client);
  if (outcome === "retry") {
    client.close();
    return undefined;
  }
  if (outcome === "refused") {
    client.close();
    return false;
  }
  registration.isOutageSaid = false;
  return client;
}

/**
 * Holds the seat while the program runs: when the connection ends, reconnects, and registers the program again if
 * the seatd that answers no longer holds its seat, as after a restart.
 */
async function keepRegistered(deps: PipeRunDeps, registration: Registration): Promise<void> {
  await runUntilDone(undefined, async (): Promise<LoopStep<undefined>> => {
    const held = registration.client;
    if (held !== undefined) {
      await endOf(held);
      registration.client = undefined;
    }
    if (registration.isDone) {
      return { kind: "done" };
    }
    const client = await reconnect(deps, registration);
    if (client === false) {
      registration.isRefused = true;
      return { kind: "done" };
    }
    if (registration.isDone) {
      client?.close();
      return { kind: "done" };
    }
    registration.client = client;
    if (client !== undefined) {
      registration.onRegistered?.();
    }
    return { kind: "continue", next: undefined };
  });
}

export type { StartReport };
export { keepRegistered, RECONNECT_MS, reportStart };
