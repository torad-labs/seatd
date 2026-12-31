import type { SubscribeEventsArguments } from "@seatd/protocol/verb-subscribe-events";
import type { WatchResizeArguments } from "@seatd/protocol/verb-watch";
import type { RawGridArguments, ResizeArguments } from "@seatd/protocol/verbs-seat-input";
import type { AttachArguments, SubscribeArguments } from "@seatd/protocol/verbs-streams";
import { invalidSeatNameFailure, screenGoneFailure, seatUnknownFailure } from "@seatd/protocol/wire-refusals";
import { type GridSize, parseGridSize, VIEWPORT_GRID_LIMITS } from "#kernel/grid-size.ts";
import { parseSeatGroup } from "#kernel/seat-group.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { DispatchOutcome } from "./dispatch-outcome.types.ts";
import type { FeatureServices, ServerVerbContext } from "./feature-ports.port.ts";
import { gridFailureOf } from "./wire-errors.policy.ts";

/** How fitting a seat's canonical grid to an interactive viewport ended. */
type ViewportFit =
  | { readonly kind: "canonical"; readonly canonical: GridSize }
  | { readonly kind: "noScreen" }
  | { readonly kind: "ptyRefused"; readonly canonical: GridSize };

/**
 * The latest interactive viewport sets the model and PTY grid, smaller as well as larger.
 * A refused or throwing PTY leg leaves the prior model untouched, including its cells.
 */
function fitSeatForViewport(features: FeatureServices, seat: SeatName, viewport: GridSize): ViewportFit {
  const previous = features.screens.sizeOf(seat);
  if (previous === undefined) {
    return { kind: "noScreen" };
  }
  if (previous.cols === viewport.cols && previous.rows === viewport.rows) {
    return { kind: "canonical", canonical: previous };
  }
  // Seat resize changes the PTY first, then the screen. A refused or throwing PTY must not
  // truncate the model: growing a truncated screen back cannot restore its lost cells.
  const resized = features.seats.resize(seat, viewport);
  if (!resized.ok) {
    return { kind: "ptyRefused", canonical: previous };
  }
  return { kind: "canonical", canonical: viewport };
}

/** The fitted canonical grid, or the requested viewport when no screen exists. */
function canonicalAfterFit(fitted: ViewportFit, viewport: GridSize): GridSize {
  if (fitted.kind === "noScreen") {
    return viewport;
  }
  return fitted.canonical;
}

function resizeViewport(
  features: FeatureServices,
  args: { readonly seat: SeatName; readonly grid: RawGridArguments },
): DispatchOutcome {
  const grid = parseGridSize({ cols: args.grid.cols, rows: args.grid.rows }, VIEWPORT_GRID_LIMITS);
  if (!grid.ok) {
    return { kind: "refused", failure: gridFailureOf(grid.error) };
  }
  if (!features.seats.isAlive(args.seat)) {
    return { kind: "refused", failure: seatUnknownFailure(args.seat) };
  }
  // A live seat without a screen echoes metadata without touching a PTY. Otherwise the
  // model and PTY follow this window together; a refused PTY leg leaves the model untouched.
  const fitted = fitSeatForViewport(features, args.seat, grid.value);
  if (fitted.kind === "ptyRefused") {
    return { kind: "refused", failure: seatUnknownFailure(args.seat) };
  }
  return { kind: "viewportResize", seat: args.seat, viewport: grid.value };
}

export function runResize(context: ServerVerbContext, args: ResizeArguments): Promise<DispatchOutcome> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  if (args.isViewportResize) {
    return Promise.resolve(resizeViewport(features, { seat: seat.value, grid: args.grid }));
  }
  const grid = parseGridSize({ cols: args.grid.cols, rows: args.grid.rows });
  if (!grid.ok) {
    return Promise.resolve({ kind: "refused", failure: gridFailureOf(grid.error) });
  }
  const resized = features.seats.resize(seat.value, grid.value);
  if (!resized.ok) {
    return Promise.resolve({ kind: "refused", failure: seatUnknownFailure(args.seat) });
  }
  return Promise.resolve({ kind: "reply", result: {} });
}

export function runAttach(context: ServerVerbContext, args: AttachArguments): Promise<DispatchOutcome> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  if (args.viewport !== undefined) {
    const grid = parseGridSize({ cols: args.viewport.cols, rows: args.viewport.rows }, VIEWPORT_GRID_LIMITS);
    if (!grid.ok) {
      return Promise.resolve({ kind: "refused", failure: gridFailureOf(grid.error) });
    }
    if (!features.seats.isAlive(seat.value)) {
      return Promise.resolve({ kind: "refused", failure: screenGoneFailure(args.seat) });
    }
    // As with resize, this interactive window sets the shared reflow. A missing screen still
    // attaches; a refused PTY leg reports the unchanged prior grid.
    const fitted = fitSeatForViewport(features, seat.value, grid.value);
    return Promise.resolve({
      kind: "attachStream",
      seat: seat.value,
      viewport: grid.value,
      canonical: canonicalAfterFit(fitted, grid.value),
      shouldRestoreInputModes: args.shouldRestoreInputModes,
    });
  }
  if (!features.seats.isAlive(seat.value)) {
    return Promise.resolve({ kind: "refused", failure: screenGoneFailure(args.seat) });
  }
  return Promise.resolve({
    kind: "attachStream",
    seat: seat.value,
    viewport: undefined,
    canonical: undefined,
    shouldRestoreInputModes: args.shouldRestoreInputModes,
    ...(args.shouldAnswerTerminalQueries === true && { shouldAnswerTerminalQueries: true }),
  });
}

export function runSubscribe(context: ServerVerbContext, args: SubscribeArguments): Promise<DispatchOutcome> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  // Legacy Dispatch.kt:1408-1416 refuses a missing screen: a subscription with no live stream
  // would hold the idle lease for nothing. A detailed subscription to a seat whose exit is retained
  // has that exit to receive, right after its ack, and the exit ends it (docs/architecture.md
  // section 4).
  const hasRetainedExit = args.isExitDetailed && features.events.hasRetainedExit(seat.value);
  if (!(hasRetainedExit || features.screens.readFrame(seat.value).ok)) {
    return Promise.resolve({ kind: "refused", failure: screenGoneFailure(args.seat) });
  }
  return Promise.resolve({
    kind: "subscribeStream",
    seat: seat.value,
    isExitDetailed: args.isExitDetailed,
    ...(args.shouldWatchActivity === true && { shouldWatchActivity: true }),
    ...(args.silentForMs !== undefined && { silentForMs: args.silentForMs }),
    ...(args.events !== undefined && { events: args.events }),
  });
}

export function runSubscribeEvents(
  _context: ServerVerbContext,
  args: SubscribeEventsArguments,
): Promise<DispatchOutcome> {
  if (args.scope === "group") {
    const group = parseSeatGroup(args.group);
    if (!group.ok) {
      return Promise.resolve({ kind: "refused", failure: { code: "MALFORMED", reason: group.error } });
    }
    return Promise.resolve({
      kind: "subscribeEventsStream",
      scope: "group",
      group: group.value,
      ...(args.filter !== undefined && { filter: args.filter }),
    });
  }
  return Promise.resolve({
    kind: "subscribeEventsStream",
    scope: "all",
    ...(args.filter !== undefined && { filter: args.filter }),
  });
}

/** Read-only stream setup: the requested crop never participates in canonical geometry. */
export function runWatch(context: ServerVerbContext, args: AttachArguments): Promise<DispatchOutcome> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  let viewport: GridSize | undefined;
  if (args.viewport !== undefined) {
    const grid = parseGridSize({ cols: args.viewport.cols, rows: args.viewport.rows }, VIEWPORT_GRID_LIMITS);
    if (!grid.ok) {
      return Promise.resolve({ kind: "refused", failure: gridFailureOf(grid.error) });
    }
    viewport = grid.value;
  }
  if (!features.seats.isAlive(seat.value)) {
    return Promise.resolve({ kind: "refused", failure: screenGoneFailure(args.seat) });
  }
  return Promise.resolve({
    kind: "attachStream",
    seat: seat.value,
    viewport,
    canonical: features.screens.sizeOf(seat.value),
    shouldRestoreInputModes: args.shouldRestoreInputModes,
  });
}

/** Retarget only this connection's observer streams; this path never grows or resizes a terminal. */
export function runWatchResize(
  context: ServerVerbContext,
  args: WatchResizeArguments,
): Promise<DispatchOutcome> {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  const grid = parseGridSize({ cols: args.grid.cols, rows: args.grid.rows }, VIEWPORT_GRID_LIMITS);
  if (!grid.ok) {
    return Promise.resolve({ kind: "refused", failure: gridFailureOf(grid.error) });
  }
  if (!context.features.seats.isAlive(seat.value)) {
    return Promise.resolve({ kind: "refused", failure: seatUnknownFailure(args.seat) });
  }
  return Promise.resolve({ kind: "viewportResize", seat: seat.value, viewport: grid.value });
}
