import { type ClientFailure, describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import { type PipeReportEvent, pipeReportArgumentsOf } from "@seatd/protocol/verb-pipe-seat";
import { type PipeSpawnResult, readPipeReportResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { ChildExit, PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { type LoopStep, runUntilDone } from "./pipe-stream-drain.service.ts";

/*
 * Sending a pipe seat's `pipeReport` events and ensuring the final exit report survives a stale socket or brief
 * daemon disconnect within `EXIT_REPORT_MS`, preserving request order behind `started` and queued telemetry.
 */

/** How long the exit report may hold the launcher's own exit up. */
const EXIT_REPORT_MS = 2000;
/** Wait between exit-report retries after a fresh connect or send fails transiently. */
const EXIT_RETRY_MS = 100;

/** Tells seatd what became of the program; the failure, or undefined when seatd took it. */
async function reportFailure(
  client: SeatdClient,
  plan: PipeSpawnResult,
  event: PipeReportEvent,
  replacement?: number | undefined,
): Promise<ClientFailure | undefined> {
  const reported = await client.call("pipeReport", {
    args: pipeReportArgumentsOf({
      seat: plan.seat,
      token: plan.token,
      event,
      ...(replacement !== undefined && { replacement }),
    }),
    read: readPipeReportResult,
  });
  if (reported.ok) {
    return undefined;
  }
  return reported.error;
}

/** Tells seatd what became of the program; the refusal's reason, or undefined when seatd took it. */
async function report(
  client: SeatdClient,
  plan: PipeSpawnResult,
  event: PipeReportEvent,
  replacement?: number | undefined,
): Promise<string | undefined> {
  return (await reportFailure(client, plan, event, replacement))?.reason;
}

/** The refusals of a seatd that is stopping, or that closes the connection as idle: neither answers what was asked. */
const DISCONNECT_REASONS: readonly string[] = [
  REFUSAL_REASON.quiesced,
  REFUSAL_REASON.idleTimeout,
  "daemon shutting down",
];

/** Whether a failure happened because seatd disconnected or is about to, rather than answering for real. */
function isTransientDisconnect(failure: ClientFailure): boolean {
  if (failure.kind !== "refused") {
    return true;
  }
  return failure.error === ERROR_CODE.backendDenied && DISCONNECT_REASONS.includes(failure.reason);
}

interface ExitAttempt {
  readonly deps: PipeRunDeps;
  readonly registration: Registration;
  readonly exit: ChildExit;
  client: SeatdClient | undefined;
  isTimedOut: boolean;
  isSettled: boolean;
  isFirstAttempt: boolean;
  lastError: string | undefined;
}

function closeAttemptClient(attempt: ExitAttempt): void {
  const current = attempt.client;
  attempt.client = undefined;
  if (current !== undefined && current === attempt.registration.client) {
    attempt.registration.client = undefined;
  }
  current?.close();
}

async function ensureExitClient(attempt: ExitAttempt): Promise<SeatdClient | undefined> {
  if (attempt.client !== undefined && attempt.client.failure === undefined) {
    return attempt.client;
  }
  closeAttemptClient(attempt);
  if (!attempt.isFirstAttempt) {
    await attempt.deps.sleep(EXIT_RETRY_MS);
    if (attempt.isTimedOut) {
      return undefined;
    }
  }
  attempt.isFirstAttempt = false;
  const connected = await attempt.deps.connect(attempt.registration.root);
  if (attempt.isTimedOut) {
    if (connected.ok) {
      connected.value.close();
    }
    return undefined;
  }
  if (!connected.ok) {
    attempt.lastError = connected.error;
    return undefined;
  }
  attempt.client = connected.value;
  return attempt.client;
}

async function stepExitReport(attempt: ExitAttempt): Promise<LoopStep<undefined>> {
  if (attempt.isTimedOut) {
    return { kind: "done" };
  }
  const client = await ensureExitClient(attempt);
  if (attempt.isTimedOut) {
    return { kind: "done" };
  }
  if (client === undefined) {
    return { kind: "continue", next: undefined };
  }
  const hadHeldClient = attempt.isFirstAttempt && client === attempt.registration.client;
  attempt.isFirstAttempt = false;
  const failed = await reportFailure(client, attempt.registration.plan, { kind: "exited", ...attempt.exit });
  if (failed === undefined) {
    attempt.isSettled = true;
    closeAttemptClient(attempt);
    return { kind: "done" };
  }
  if (!isTransientDisconnect(failed)) {
    attempt.isSettled = true;
    attempt.deps.err(
      `seatd-pipe: seatd did not take the exit of seat ${attempt.registration.plan.seat}: ${failed.reason}`,
    );
    closeAttemptClient(attempt);
    return { kind: "done" };
  }
  attempt.lastError = describeFailure(failed);
  closeAttemptClient(attempt);
  // Retry right away when a held socket just closed (idle lease or half-close); wait only after a fresh try fails.
  if (hadHeldClient) {
    attempt.isFirstAttempt = true;
  }
  return { kind: "continue", next: undefined };
}

/**
 * Tells seatd how the program ended, on the connection held first (preserving order behind `started` and any queued
 * telemetry) and retrying on a fresh connection when a stale socket or transient failure cuts the send short, for at
 * most `EXIT_REPORT_MS`.
 */
async function reportExit(deps: PipeRunDeps, registration: Registration, exit: ChildExit): Promise<void> {
  if (registration.isRefused === true && registration.client === undefined) {
    return;
  }
  const attempt: ExitAttempt = {
    deps,
    registration,
    exit,
    client: registration.client,
    isTimedOut: false,
    isSettled: false,
    isFirstAttempt: true,
    lastError: undefined,
  };
  const timeout = deps.sleep(EXIT_REPORT_MS).then(() => {
    attempt.isTimedOut = true;
  });
  await Promise.race([runUntilDone(undefined, () => stepExitReport(attempt)), timeout]);
  closeAttemptClient(attempt);
  registration.client?.close();
  if (!attempt.isSettled && attempt.lastError !== undefined) {
    deps.err(
      `seatd-pipe: seatd did not take the exit of seat ${registration.plan.seat}: ${attempt.lastError}`,
    );
  }
}

export { EXIT_REPORT_MS, isTransientDisconnect, report, reportExit, reportFailure };
