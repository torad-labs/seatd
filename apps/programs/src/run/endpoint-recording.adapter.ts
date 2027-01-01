import type { Endpoint } from "@seatd/program/reactions";
import { MANAGED_UNKNOWN_LAUNCH, type ManagedLaunch } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import { readFrames } from "../adapters/host-files/program-files.adapter.ts";
import { catalogOf } from "./endpoint-catalog.policy.ts";
import { Evidence } from "./endpoint-evidence.policy.ts";
import { changed, checkTime, type Limit, pause } from "./endpoint-wait.adapter.ts";
import { EndpointDeadlineError } from "./late-cleanup.policy.ts";
import { command, DaemonRefusal } from "./managed.adapter.ts";
import type { Receipt, Request } from "./reactions.policy.ts";

const RECONCILE_POLL_MS = 250;
const INCOMPLETE_RETRY_MS = 50;
const MAX_INCOMPLETE_RETRIES = 10;
const MANAGED_OPERATION_INCOMPLETE = "managed operation incomplete; reconcile the keyed receipt";

const TERMINAL_LAUNCH_STATUSES: ReadonlySet<ManagedLaunch["status"]> = new Set([
  "exited",
  "failed",
  "settled",
  "retiring",
]);

const PROVIDER_EXIT_REFUSALS: ReadonlySet<string> = new Set([
  MANAGED_UNKNOWN_LAUNCH,
  MANAGED_OPERATION_INCOMPLETE,
  "wrong owner, episode, source or generation",
  "action receipt missing",
  "stale managed episode",
]);

type LaunchTerminalState = "unknown-launch" | "terminal" | "live";

function isTerminalLaunchStatus(status: ManagedLaunch["status"]): boolean {
  return TERMINAL_LAUNCH_STATUSES.has(status);
}

function isManagedIncompleteRefusal(error: unknown): boolean {
  return error instanceof DaemonRefusal && error.message === MANAGED_OPERATION_INCOMPLETE;
}

function isPossibleProviderExitError(error: unknown): boolean {
  if (error instanceof DaemonRefusal) {
    return PROVIDER_EXIT_REFUSALS.has(error.message);
  }
  return (
    error instanceof Error &&
    (error.message === "Endpoint assignment is no longer active" ||
      error.message === "Missing endpoint assignment")
  );
}

async function inspectLaunchState(
  root: string,
  launchKey: string,
  limit: Limit,
): Promise<LaunchTerminalState> {
  try {
    const inspected = await command(root, { op: "inspect", launchKey }, limit);
    if (isTerminalLaunchStatus(inspected.status)) {
      return "terminal";
    }
    return "live";
  } catch (error) {
    if (error instanceof DaemonRefusal && error.message === MANAGED_UNKNOWN_LAUNCH) {
      return "unknown-launch";
    }
    throw error;
  }
}

async function isLaunchTerminal(
  root: string,
  launchKey: string,
  options: { readonly limit: Limit },
): Promise<boolean> {
  return (await inspectLaunchState(root, launchKey, options.limit)) !== "live";
}

async function isTerminalSendFailure(
  root: string,
  launchKey: string,
  options: { readonly limit: Limit; readonly error: unknown },
): Promise<LaunchTerminalState> {
  const { limit, error } = options;
  if (!isPossibleProviderExitError(error)) {
    return "live";
  }
  if (error instanceof DaemonRefusal && error.message === MANAGED_UNKNOWN_LAUNCH) {
    return "unknown-launch";
  }
  let retries = 0;
  if (isManagedIncompleteRefusal(error)) {
    retries = MAX_INCOMPLETE_RETRIES;
  }
  async function check(remaining: number): Promise<LaunchTerminalState> {
    const state = await inspectLaunchState(root, launchKey, limit);
    if (state !== "live" || remaining <= 0) {
      return state;
    }
    await pause(limit, INCOMPLETE_RETRY_MS);
    return await check(remaining - 1);
  }
  return await check(retries);
}

interface First {
  readonly frame: ReturnType<typeof catalogOf>;
  readonly offset: number;
  readonly endpoint?: Endpoint;
}

async function catalog(endpoint: Endpoint, launch: ManagedLaunch): Promise<First> {
  const [first] = await readFrames(launch.directory, 0);
  if (first?.frame.seq !== 1 || first.frame.source !== launch.source) {
    throw new Error("Missing endpoint catalog for this source");
  }
  return { frame: catalogOf(endpoint, first.frame), offset: first.offset, endpoint };
}

class Recording {
  readonly launch: ManagedLaunch;
  readonly evidence: Evidence;
  offset: number;
  seq = 1;
  closed: boolean;

  constructor(launch: ManagedLaunch, first: First, request: Request) {
    this.closed = false;
    this.launch = launch;
    this.offset = first.offset;
    if (first.endpoint === undefined) {
      this.evidence = new Evidence(request, launch.seat, first.frame);
    } else {
      this.evidence = new Evidence(request, launch.seat, {
        catalog: first.frame,
        endpoint: first.endpoint,
      });
    }
  }

  observe(frame: PipeStreamV2Frame): void {
    if (
      this.closed ||
      frame.seq !== this.seq + 1 ||
      frame.source !== this.launch.source ||
      frame.kind === "gap" ||
      frame.kind === "catalog"
    ) {
      throw new Error("Discontinuous endpoint recording");
    }
    this.seq = frame.seq;
    this.closed = frame.kind === "closed";
    if ("generation" in frame) {
      if (
        frame.child !== this.launch.child ||
        frame.generation !== this.launch.generation ||
        frame.catalogRev !== this.evidence.catalog.catalogRev
      ) {
        throw new Error("Endpoint recording changed child, generation or catalog");
      }
      this.evidence.observe(frame);
    }
  }

  async read(limit: Limit): Promise<void> {
    checkTime(limit);
    const batch = await readFrames(this.launch.directory, this.offset);
    if (batch.length === 0) {
      return;
    }
    for (const { frame, offset } of batch) {
      this.observe(frame);
      this.offset = offset;
    }
    await this.read(limit);
  }
}

async function lookupReceipt(
  root: string,
  launchKey: string,
  id: string,
  limit: Limit,
): Promise<{ readonly receipt: ActionReceipt | null; readonly isTerminal: boolean }> {
  async function attempt(
    remaining: number,
  ): Promise<{ readonly receipt: ActionReceipt | null; readonly isTerminal: boolean }> {
    try {
      const { receipt } = await command(root, { op: "lookup", launchKey, id }, limit);
      return { receipt, isTerminal: false };
    } catch (error) {
      if (error instanceof DaemonRefusal && error.message === MANAGED_UNKNOWN_LAUNCH) {
        return { receipt: null, isTerminal: true };
      }
      if (!isManagedIncompleteRefusal(error) || remaining <= 0) {
        throw error;
      }
      await pause(limit, INCOMPLETE_RETRY_MS);
      return await attempt(remaining - 1);
    }
  }
  return await attempt(MAX_INCOMPLETE_RETRIES);
}

async function checkRecorded(
  root: string,
  recording: Recording,
  limit: Limit,
  isRecordedOnly: boolean,
): Promise<Receipt | null | undefined> {
  await recording.read(limit);
  const looked = await lookupReceipt(root, recording.launch.launchKey, recording.evidence.id, limit);
  if (looked.receipt === null) {
    return null;
  }
  const confirmed = recording.evidence.confirmed(looked.receipt);
  if (confirmed !== undefined) {
    return confirmed;
  }
  const isRetiredRefusal = looked.receipt.outcome === "refused" && looked.receipt.reason === "retired";
  if (isRecordedOnly || recording.closed || looked.isTerminal || isRetiredRefusal) {
    return null;
  }
  return undefined;
}

async function reconcile(
  root: string,
  recording: Recording,
  limit: Limit,
  mode?: "recorded",
): Promise<Receipt | undefined> {
  if (mode === "recorded") {
    return (await checkRecorded(root, recording, limit, true)) ?? undefined;
  }

  async function waitSlice(): Promise<Receipt | undefined> {
    checkTime(limit);
    const stepDeadline = Math.min(limit.deadline, Date.now() + RECONCILE_POLL_MS);
    try {
      const value = await changed(recording.launch.directory, { ...limit, deadline: stepDeadline }, () =>
        checkRecorded(root, recording, limit, false),
      );
      return value ?? undefined;
    } catch (error) {
      if (limit.signal.aborted || !(error instanceof EndpointDeadlineError) || Date.now() >= limit.deadline) {
        throw error;
      }
      if (await isLaunchTerminal(root, recording.launch.launchKey, { limit })) {
        return (await checkRecorded(root, recording, limit, true)) ?? undefined;
      }
      return await waitSlice();
    }
  }

  return await waitSlice();
}

export { catalog, isLaunchTerminal, isTerminalLaunchStatus, isTerminalSendFailure, Recording, reconcile };
