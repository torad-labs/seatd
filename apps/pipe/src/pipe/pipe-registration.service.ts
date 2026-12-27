import { type ClientFailure, describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import { SEAT_CLASSIFICATION_CAPABILITY } from "@seatd/protocol/seat-classification";
import { PIPE_SWAP_REPORTS_CAPABILITY, pipeSpawnArgumentsOf } from "@seatd/protocol/verb-pipe-seat";
import {
  type PipeSpawnResult,
  readPipeReportResult,
  readPipeSpawnResult,
} from "@seatd/protocol/verb-pipe-seat-results";
import { PIPE_SEAT_RENAME_CAPABILITY } from "@seatd/protocol/verb-seat-rename";
import { isTransientDisconnect, reportFailure } from "./pipe-exit-report.service.ts";
import type { PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { type LoopStep, runUntilDone } from "./pipe-stream-drain.service.ts";

/*
 * A pipe seat's hold on seatd while its program runs (docs/architecture.md): the reports of its start and its exit, and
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

type AdoptOutcome = "adopted" | "retry" | "refused" | "stopped";

type ReconnectResult =
  | { readonly kind: "connected"; readonly client: SeatdClient }
  | { readonly kind: "retry" }
  | { readonly kind: "refused" }
  | { readonly kind: "stopped" };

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

interface AdoptPlacement {
  group?: string;
  kind?: Registration["kind"];
  isEphemeral?: boolean;
  tags?: Registration["tags"];
}

function adoptPlacementOf(registration: Registration, client: SeatdClient): AdoptPlacement {
  const base: AdoptPlacement = {};
  if (registration.group !== undefined) {
    base.group = registration.group;
  }
  if (client.hasCapability(SEAT_CLASSIFICATION_CAPABILITY)) {
    if (registration.kind !== undefined) {
      base.kind = registration.kind;
    }
    if (registration.isEphemeral === true) {
      base.isEphemeral = true;
    }
    if (registration.tags !== undefined) {
      base.tags = registration.tags;
    }
  }
  return base;
}

async function sendAdopt(
  deps: PipeRunDeps,
  registration: Registration,
  client: SeatdClient,
  isHeld: boolean,
): Promise<AdoptOutcome> {
  const { plan } = registration;
  const adopted = await client.call("pipeSpawn", {
    args: pipeSpawnArgumentsOf({
      ...adoptPlacementOf(registration, client),
      seat: plan.seat,
      provider: registration.executable,
      workDir: deps.cwd,
      extraArgs: registration.args,
      adopt: {
        pid: registration.pid,
        scope: plan.scope,
        token: plan.token,
        replacement: registration.replacement ?? 0,
        conversationSince: registration.conversationSince ?? 0,
      },
      hostSession: registration.hostSession,
    }),
    read: readPipeSpawnResult,
  });
  if (registration.isDone) {
    return "stopped";
  }
  if (adopted.ok) {
    if (!isHeld) {
      deps.err(`seatd-pipe: seat ${plan.seat} registered again with seatd`);
    }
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
  const { reason } = adopted.error;
  deps.err(`seatd-pipe: seatd would not register seat ${plan.seat} again: ${reason}`);
  if (reason.includes(REFUSAL_REASON.seatKilled)) {
    registration.onKilled?.();
  }
  return "refused";
}

/** One registration of the program that runs now; "retry" when its replacement began before seatd was told of it. */
async function adoptRunning(
  deps: PipeRunDeps,
  registration: Registration,
  client: SeatdClient,
): Promise<AdoptOutcome> {
  if (registration.isDone) {
    return "stopped";
  }
  const { plan } = registration;
  const known = await client.identify(plan.token);
  if (registration.isDone) {
    return "stopped";
  }
  if (registration.swapInFlight !== undefined) {
    return "retry";
  }
  const isHeld = known.ok && known.value.seat === plan.seat;
  // Refresh held-seat reportConnection via authenticated pipeSpawn adopt on daemons supporting `pipes.again`.
  if (isHeld && !client.hasCapability(PIPE_SEAT_RENAME_CAPABILITY)) {
    // A switch while the connection was down left the daemon with the old pid.
    if (registration.hasReplaced) {
      await reportFailure(
        client,
        plan,
        {
          kind: "replaced",
          pid: registration.pid,
          conversationSince: registration.conversationSince ?? 0,
        },
        registration.replacement,
      );
    }
    return "adopted";
  }
  if (!known.ok && isTransientDisconnect(known.error)) {
    return "retry";
  }
  return await sendAdopt(deps, registration, client, isHeld);
}

/**
 * Registers the running program again with a seatd that no longer holds its seat, or refreshes the authenticated
 * report connection on a daemon that still holds it, in the group it was first asked for. Retries transient daemon
 * states; stops on permanent refusals or shutdown. A replacement under way is waited for. One that begins meanwhile has
 * no connection to be reported on, so once it is over the program that runs then is registered.
 */
async function adoptAgain(
  deps: PipeRunDeps,
  registration: Registration,
  client: SeatdClient,
): Promise<AdoptOutcome> {
  if (registration.swapInFlight !== undefined) {
    await registration.swapInFlight;
    return await adoptAgain(deps, registration, client);
  }
  const { replacement } = registration;
  const outcome = await adoptRunning(deps, registration, client);
  if (registration.swapInFlight !== undefined || registration.replacement !== replacement) {
    return await adoptAgain(deps, registration, client);
  }
  return outcome;
}

/** One reconnect: a new connection that holds the seat, or retry, refused, or stopped on shutdown. */
async function reconnect(deps: PipeRunDeps, registration: Registration): Promise<ReconnectResult> {
  await deps.sleep(RECONNECT_MS);
  if (registration.isDone) {
    return { kind: "stopped" };
  }
  const connected = await deps.connect(registration.root);
  if (registration.isDone) {
    if (connected.ok) {
      connected.value.close();
    }
    return { kind: "stopped" };
  }
  if (!connected.ok) {
    if (!registration.isOutageSaid) {
      registration.isOutageSaid = true;
      deps.err(
        `seatd-pipe: seatd went away (${connected.error}); seat ${registration.plan.seat} is registered again once it answers`,
      );
    }
    return { kind: "retry" };
  }
  const client = connected.value;
  if (!client.hasCapability(PIPE_SWAP_REPORTS_CAPABILITY)) {
    client.close();
    return { kind: "refused" };
  }
  const outcome = await adoptAgain(deps, registration, client);
  if (outcome !== "adopted") {
    client.close();
    return { kind: outcome };
  }
  registration.isOutageSaid = false;
  return { kind: "connected", client };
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
    const result = await reconnect(deps, registration);
    if (result.kind === "stopped" || registration.isDone) {
      if (result.kind === "connected") {
        result.client.close();
      }
      return { kind: "done" };
    }
    if (result.kind === "refused") {
      registration.isRefused = true;
      return { kind: "done" };
    }
    if (result.kind === "connected") {
      registration.client = result.client;
      registration.onRegistered?.();
    }
    return { kind: "continue", next: undefined };
  });
}

export type { StartReport };
export { keepRegistered, RECONNECT_MS, reportStart };
