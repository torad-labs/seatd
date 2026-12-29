import type { Output } from "../cli/cli-environment.types.ts";
import { isClosedIoError } from "../cli/closed-io.policy.ts";
import { runAttach } from "../commands/attach.handler.ts";
import { detailOf } from "../session/attach-end.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Line } from "../style/rich-line.types.ts";
import type { TopView } from "./top-frame.types.ts";
import { keysOf } from "./top-keys.policy.ts";
import type { Live, TopRun } from "./top-live.types.ts";
import { readStatus, refresh } from "./top-refresh.service.ts";
import { NO_SAMPLES } from "./top-samples.policy.ts";
import { initialState, pressed, type TopAction } from "./top-state.policy.ts";
import { shownSeats, topBlock } from "./top-view.policy.ts";

/*
 * `seatd top` while it runs: it reads the daemon every interval and draws, and draws again on each key and each
 * resize. When the daemon stops answering it says so, keeps the last seats it read, and connects again at each
 * interval. Enter hands the terminal to a read-only attach and takes it back when the attach ends. Nothing here
 * writes to a seat: the only verbs it sends read.
 */

const READ_ONLY = { isRawTransport: false, isSafeRender: false, isReadOnly: true } as const;
/** The view's exit when its terminal refuses a drawing: what an attach whose terminal went away exits with. */
const EXIT_SCREEN_FAILED = 1;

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

/** Reads and draws, then arms the next tick. */
async function tick(run: TopRun, live: Live): Promise<void> {
  live.isTicking = true;
  try {
    await refresh(run, live);
    draw(run, live);
  } finally {
    live.isTicking = false;
    armTimer(run, live);
  }
}

/** Ticks now, unless a tick is under way: that one arms the next itself, so no second loop starts. */
function runTick(run: TopRun, live: Live): void {
  if (live.isEnded || live.isAttached || live.isTicking) {
    return;
  }
  void tick(run, live).catch((error: unknown): void => failView(run, live, error));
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

export { runTopView };
