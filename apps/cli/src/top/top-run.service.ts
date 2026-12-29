import type { ClientFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import type { WorkingFolder } from "@seatd/client/working-folder";
import type { TtyPort } from "../adapters/tty/tty.adapter.ts";
import type { CliEnvironment, Output } from "../cli/cli-environment.types.ts";
import { isClosedIoError } from "../cli/closed-io.policy.ts";
import { connectToDaemon } from "../cli/fleet-connection.adapter.ts";
import type { TopCommand } from "../cli/top-command.policy.ts";
import { runAttach } from "../commands/attach.handler.ts";
import { detailOf } from "../session/attach-end.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Line } from "../style/rich-line.types.ts";
import type { TopFrame, TopView } from "./top-frame.types.ts";
import { keysOf } from "./top-keys.policy.ts";
import { readTop } from "./top-reading.service.ts";
import { NO_SAMPLES, sampled } from "./top-samples.policy.ts";
import type { TopScreen } from "./top-screen.service.ts";
import { initialState, pressed, type TopAction } from "./top-state.policy.ts";
import { shownSeats, topBlock } from "./top-view.policy.ts";

/*
 * `seatd top` while it runs: it reads the daemon every interval and draws, and draws again on each key and each
 * resize. When the daemon stops answering it says so, keeps the last seats it read, and connects again at each
 * interval. Enter hands the terminal to a read-only attach and takes it back when the attach ends. Nothing here
 * writes to a seat: the only verbs it sends read.
 */

/** The most readings a sparkline keeps. */
const MOST_SAMPLES = 200;
const MS_PER_SECOND = 1000;
const READ_ONLY = { isRawTransport: false, isSafeRender: false, isReadOnly: true } as const;
/** The view's exit when its terminal refuses a drawing: what an attach whose terminal went away exits with. */
const EXIT_SCREEN_FAILED = 1;

interface TopRun {
  readonly command: TopCommand;
  readonly environment: CliEnvironment;
  readonly rootFlag: string | undefined;
  /** The terminal's look; the view keeps its width at the terminal's own. */
  readonly look: Look;
  readonly tty: TtyPort;
  readonly screen: TopScreen;
}

/** What changes while the view runs. */
interface Live {
  view: TopView;
  client: SeatdClient | undefined;
  places: Map<string, WorkingFolder>;
  lost: string | undefined;
  said: string | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** A tick is under way, which arms the next one when it ends. */
  isTicking: boolean;
  isAttached: boolean;
  isEnded: boolean;
  removers: (() => void)[];
  end(exitCode: number): void;
}

function noticeOf(live: Live): Line | undefined {
  if (live.lost !== undefined) {
    return [toned("warn", live.lost)];
  }
  if (live.said !== undefined) {
    return [toned("dim", live.said)];
  }
  return undefined;
}

function draw(run: TopRun, live: Live): void {
  if (live.isEnded || live.isAttached) {
    return;
  }
  live.view = { ...live.view, notice: noticeOf(live), now: Date.now() };
  const block = topBlock(live.view);
  try {
    run.screen.draw(block, live.view.look);
  } catch (error: unknown) {
    // A terminal that refuses the drawing ends the view as a failure, never as a quit the person asked for.
    if (isClosedIoError(error)) {
      live.end(EXIT_SCREEN_FAILED);
      return;
    }
    throw error;
  }
}

function everyText(run: TopRun): string {
  return `${run.command.intervalMs / MS_PER_SECOND}s`;
}

/** Drops a connection that failed, so the next reading connects again; a refusal leaves it be. */
function lostWith(run: TopRun, live: Live, failure: ClientFailure): void {
  live.lost = `lost the daemon: ${failure.reason}; reconnecting every ${everyText(run)}`;
  if (failure.kind !== "refused") {
    live.client?.close();
    live.client = undefined;
  }
}

async function clientOf(run: TopRun, live: Live): Promise<SeatdClient | undefined> {
  if (live.client !== undefined) {
    return live.client;
  }
  const connected = await connectToDaemon({ env: run.environment.env, rootFlag: run.rootFlag });
  if (!connected.ok) {
    live.lost = `the daemon is not answering: ${connected.error.reason}; trying again every ${everyText(run)}`;
    return undefined;
  }
  live.client = connected.value;
  return live.client;
}

/**
 * The status of the seat whose panel is open, read again so the panel shows it as it is now, a refusal included. A
 * connection that failed leaves the panel be: the next reading says so and connects again.
 */
async function readStatus(live: Live, client: SeatdClient): Promise<void> {
  const { mode } = live.view.state;
  if (mode.kind !== "status") {
    return;
  }
  const { seat } = mode;
  const read = await client.status(seat);
  const { mode: open } = live.view.state;
  if (open.kind !== "status" || open.seat !== seat) {
    return;
  }
  if (read.ok || read.error.kind === "refused") {
    live.view = { ...live.view, status: { seat, read } };
  }
}

function took(live: Live, frame: TopFrame): void {
  const samples = sampled(live.view.samples, { at: frame.at, usage: frame.usageReply, most: MOST_SAMPLES });
  live.view = { ...live.view, frame, samples };
  live.lost = undefined;
}

async function refresh(run: TopRun, live: Live): Promise<void> {
  const client = await clientOf(run, live);
  if (client === undefined) {
    return;
  }
  const read = await readTop(client, { places: live.places, home: run.environment.env.HOME, now: Date.now });
  if (!read.ok) {
    lostWith(run, live, read.error);
    return;
  }
  took(live, read.value);
  await readStatus(live, client);
}

function failView(run: TopRun, live: Live, error: unknown): void {
  if (isClosedIoError(error)) {
    live.end(EXIT_SCREEN_FAILED);
    return;
  }
  live.lost = `view update failed: ${detailOf(error)}`;
  try {
    draw(run, live);
  } catch (drawError: unknown) {
    if (!isClosedIoError(drawError)) {
      reportError(drawError);
    }
    live.end(EXIT_SCREEN_FAILED);
  }
}

function armTimer(run: TopRun, live: Live): void {
  if (!(live.isEnded || live.isAttached)) {
    live.timer = setTimeout((): void => runTick(run, live), run.command.intervalMs);
  }
}

/** Reads and draws, then arms the next tick. One still under way does that itself, so no second loop starts. */
function runTick(run: TopRun, live: Live): void {
  if (live.isEnded || live.isAttached || live.isTicking) {
    return;
  }
  live.isTicking = true;
  void refresh(run, live)
    .then((): void => draw(run, live))
    .catch((error: unknown): void => failView(run, live, error))
    .finally((): void => {
      live.isTicking = false;
      armTimer(run, live);
    });
}

/** The lines an attach prints, kept for the view to show, the last one said. */
function attachOutput(live: Live): Output {
  const said = (line: string): void => {
    live.said = line;
  };
  return { out: said, err: said };
}

function listen(run: TopRun, live: Live): void {
  const decoder = new TextDecoder();
  const onError = (error: unknown): void => failView(run, live, error);
  live.removers.push(
    run.tty.onInput((bytes: Uint8Array) => {
      for (const key of keysOf(decoder.decode(bytes, { stream: true }))) {
        const shown = shownSeats(live.view.frame, live.view.state).map((seat) => seat.row.seat);
        const stepped = pressed(live.view.state, { key, shown });
        live.view = { ...live.view, state: stepped.state };
        void act(run, live, stepped.action).catch(onError);
      }
    }),
    run.tty.onResize(() => void resized(run, live).catch(onError)),
    run.tty.onDetachSignal(() => live.end(0)),
  );
}

function unlisten(live: Live): void {
  for (const remove of live.removers.splice(0)) {
    remove();
  }
}

/** The terminal's size now, and the look at that width. */
async function fitted(run: TopRun): Promise<Pick<TopView, "look" | "size">> {
  const size = await run.screen.size();
  return { size, look: { ...run.look, width: size.cols } };
}

async function resized(run: TopRun, live: Live): Promise<void> {
  const fit = await fitted(run);
  live.view = { ...live.view, ...fit };
  draw(run, live);
}

/** Hands the terminal to a read-only attach on the seat, and takes it back, redrawn, when the attach ends. */
async function attachTo(run: TopRun, live: Live, seat: string): Promise<void> {
  live.isAttached = true;
  clearTimeout(live.timer);
  unlisten(live);
  run.tty.exitRawMode();
  const environment = { ...run.environment, output: attachOutput(live) };
  await runAttach({ seat, attach: READ_ONLY, environment, rootFlag: run.rootFlag, tty: run.tty });
  live.isAttached = false;
  if (live.isEnded) {
    return;
  }
  run.screen.open();
  listen(run, live);
  await resized(run, live);
  runTick(run, live);
}

async function act(run: TopRun, live: Live, action: TopAction): Promise<void> {
  switch (action.kind) {
    case "quit":
      live.end(0);
      return;
    case "attach":
      await attachTo(run, live, action.seat);
      return;
    case "status": {
      live.view = { ...live.view, status: undefined };
      draw(run, live);
      if (live.client !== undefined) {
        await readStatus(live, live.client);
      }
      draw(run, live);
      return;
    }
    case "draw":
      draw(run, live);
      return;
    default:
      return;
  }
}

/** Runs the view on the open screen until a key, a signal or a closed terminal ends it, and answers its exit code. */
async function runTopView(run: TopRun): Promise<number> {
  const ended = Promise.withResolvers<number>();
  const view: TopView = {
    frame: undefined,
    samples: NO_SAMPLES,
    state: initialState(run.command.levels),
    status: undefined,
    notice: undefined,
    ...(await fitted(run)),
    intervalMs: run.command.intervalMs,
    now: Date.now(),
  };
  const live: Live = {
    view,
    client: undefined,
    places: new Map(),
    lost: undefined,
    said: undefined,
    timer: undefined,
    isTicking: false,
    isAttached: false,
    isEnded: false,
    removers: [],
    end: (exitCode: number): void => {
      live.isEnded = true;
      ended.resolve(exitCode);
    },
  };
  listen(run, live);
  draw(run, live);
  runTick(run, live);
  const code = await ended.promise;
  clearTimeout(live.timer);
  unlisten(live);
  live.client?.close();
  return code;
}

export type { TopRun };
export { runTopView };
