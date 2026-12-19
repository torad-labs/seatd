import { type ClientFailure, describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import { SEAT_CLASSIFICATION_CAPABILITY } from "@seatd/protocol/seat-classification";
import {
  PIPE_SWAP_REPORTS_CAPABILITY,
  type PipeReportEvent,
  pipeReportArgumentsOf,
  pipeSpawnArgumentsOf,
} from "@seatd/protocol/verb-pipe-seat";
import {
  type PipeSpawnResult,
  readPipeReportResult,
  readPipeSpawnResult,
} from "@seatd/protocol/verb-pipe-seat-results";
import type { ChildExit, PipeRunDeps, Registration } from "./pipe-run.types.ts";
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
/** How long the exit report may hold the launcher's own exit up. */
const EXIT_REPORT_MS = 2000;

/** Tells seatd what became of the program; the refusal's reason, or undefined when seatd took it. */
async function report(
  client: SeatdClient,
  plan: PipeSpawnResult,
  event: PipeReportEvent,
): Promise<string | undefined> {
  const reported = await client.call("pipeReport", {
    args: pipeReportArgumentsOf({ seat: plan.seat, token: plan.token, event }),
    read: readPipeReportResult,
  });
  if (reported.ok) {
    return undefined;
  }
  return reported.error.reason;
}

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
    args: pipeReportArgumentsOf({ seat: plan.seat, token: plan.token, event: { kind: "started", pid } }),
    read: readPipeReportResult,
  });
  if (reported.ok) {
    return { kind: "taken" };
  }
  if (isTransientIdentifyFailure(reported.error)) {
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

/** Whether `identify` failed because seatd disconnected or is mid-quiesce/shutdown rather than answering for real. */
function isTransientIdentifyFailure(failure: ClientFailure): boolean {
  if (failure.kind !== "refused") {
    return true;
  }
  return (
    failure.error === ERROR_CODE.backendDenied &&
    (failure.reason === REFUSAL_REASON.quiesced || failure.reason === "daemon shutting down")
  );
}

/**
 * Whether `pipeSpawn` failed transiently while seatd is restarting, stopping, writing host.token, or scanning scopes.
 * A stopping seatd's closed admission passes once the next one serves. Of the capacity refusals only the one an
 * unanswered survivor scan gives clears by itself: a full fleet stays full, and asking again each second only makes
 * seatd scan its scopes each second.
 */
function isTransientAdoptFailure(failure: ClientFailure): boolean {
  if (isTransientIdentifyFailure(failure)) {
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
      await report(client, plan, { kind: "replaced", pid: registration.pid });
    }
    return "adopted";
  }
  if (!known.ok && isTransientIdentifyFailure(known.error)) {
    return "retry";
  }
  const adopted = await client.call("pipeSpawn", {
    args: pipeSpawnArgumentsOf({
      ...adoptPlacementOf(registration, client),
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

/** Tells seatd how the program ended, on the connection held or a new one, for at most `EXIT_REPORT_MS`. */
async function reportExit(deps: PipeRunDeps, registration: Registration, exit: ChildExit): Promise<void> {
  const send = async (): Promise<void> => {
    let { client } = registration;
    if (client === undefined || client.failure !== undefined) {
      const connected = await deps.connect(registration.root);
      if (!connected.ok) {
        return;
      }
      client = connected.value;
    }
    const refused = await report(client, registration.plan, { kind: "exited", ...exit });
    if (refused !== undefined) {
      deps.err(`seatd-pipe: seatd did not take the exit of seat ${registration.plan.seat}: ${refused}`);
    }
    client.close();
  };
  await Promise.race([send(), deps.sleep(EXIT_REPORT_MS)]);
  registration.client?.close();
}

export type { StartReport };
export { EXIT_REPORT_MS, keepRegistered, RECONNECT_MS, report, reportExit, reportStart };
