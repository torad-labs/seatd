import type { SeatdClient } from "@seatd/client/seatd-client";
import { drive, lastSpecOf, unwrap } from "../../e2e/_harness.ts";
import type { CodexDaemon } from "./_codex-daemon.ts";

/*
 * What the codex session tests ask of a booted daemon and write into its harness home: rollouts as
 * Codex files them, the reply status reads, and the manual clock moved on while the daemon does its
 * work on real I/O.
 */

/** How many slices `awaitValue` moves the clock before it gives up, and how far each slice moves it. */
const MAX_WAIT_SLICES = 5000;
const WAIT_SLICE_MS = 20;

/** `advance` moves the clock a quarter second at a time, yielding to real I/O between. */
const ADVANCE_STEP_MS = 250;

/** The length of `YYYY-MM-DDTHH:MM:SS`, which is what a rollout's file name carries of its start. */
const ROLLOUT_STAMP_LENGTH = 19;

/** A resume ends in `exec`, `resume` and the session's id. */
const RESUME_WORD_COUNT = 2;

/** The reply status reads for a seat, and whether it came from the seat's transcript or its screen. */
interface Reply {
  readonly text: string;
  readonly source: string;
}

/** The probe `awaitValue` asks until it answers, and what it is waiting for. */
interface ValueWait<T> {
  probe(): Promise<T | undefined>;
  readonly what: string;
}

/**
 * Advances the manual clock one slice at a time, yielding to real I/O, until the probe answers. A
 * seat's exit, the scope it settles and a restart's reap check all wait on this clock.
 */
async function awaitValue<T>(daemon: CodexDaemon, wait: ValueWait<T>): Promise<T> {
  for (let slice = 0; slice < MAX_WAIT_SLICES; slice += 1) {
    const found = await wait.probe();
    if (found !== undefined) {
      return found;
    }
    daemon.root.clock.advance(WAIT_SLICE_MS);
    await Bun.sleep(1);
  }
  throw new Error(`the daemon never showed ${wait.what}`);
}

/** Answers `true` once the seat's process has exited, as the daemon sees it. */
async function goneProbe(daemon: CodexDaemon, seat: string): Promise<true | undefined> {
  const alive = unwrap(await daemon.host.alive(seat));
  if (alive.isAlive) {
    return undefined;
  }
  return true;
}

/** Answers `true` once the survivor scan the test holds has been asked for, and otherwise after a moment. */
async function askedProbe(scan: { readonly asked: Promise<void> }): Promise<true | undefined> {
  return await Promise.race([
    scan.asked.then((): true => true),
    Bun.sleep(1).then((): undefined => undefined),
  ]);
}

/** The seat the tests drive, and a second one beside it. */
export const SEAT = "builder-a";
export const LATER_SEAT = "builder-b";

/** Each session is a rollout Codex would name; the id ends the file name. */
export const RUNNING_SESSION = "019a2b3c-0000-7000-8000-000000000001";
export const SPAWNED_SESSION = "019a2b3c-0000-7000-8000-000000000002";
export const OLD_ROW_SESSION = "019a2b3c-0000-7000-8000-000000000003";
/** A session the row is declared with, whose rollout is nowhere on disk. */
export const OLDER_SESSION = "019a2b3c-0000-7000-8000-000000000004";
/** The sessions of two seats' processes started about 10 s apart in one checkout. */
export const EARLIER_SESSION = "019a2b3c-0000-7000-8000-000000000005";
export const LATER_SESSION = "019a2b3c-0000-7000-8000-000000000006";

/** What a resume of a seat whose harness only offers a picker answers. */
export const PICKER_ONLY = "picker-only resume is not automatable";

/** How long a seat's process has run, or a rollout has lain, before a look at the seat. */
export const SEAT_RUNS_MS = 1000;
export const ROLLOUT_LIES_MS = 1000;

/** Far enough on that an earlier seat's rollout lies before a later seat's window. */
export const EARLIER_WINDOW_PASSES_MS = 8000;

/** What is left of that window after the earlier seat's process has run and been looked at. */
export const EARLIER_WINDOW_REST_MS = 7000;

/** How long a later seat's process runs before it begins its rollout, and how long that rollout lies. */
export const LATER_SEAT_RUNS_MS = 2000;
export const LATER_ROLLOUT_LIES_MS = 5000;

/** How old an old rollout is, and how far apart two seats' processes start, when the later one does. */
export const OLD_ROLLOUT_AGE_MS = 10_000;

/** How far past the reach of two starts the first look at the later seat comes. */
export const PAST_REACH_BY_MS = 10_000;

/** The reply each session's rollout holds, so status says which rollout it read as the seat's. */
export function replyIn(sessionId: string): string {
  return `the reply in ${sessionId}`;
}

/**
 * A rollout as Codex files it, `<home>/.codex/sessions/YYYY/MM/DD/rollout-<start>-<id>.jsonl` unless
 * another sessions folder under the home is named, opening with the `session_meta` that names its
 * session, the folder it was begun in and when, then one reply.
 */
export async function writeRollout(
  daemon: CodexDaemon,
  rollout: { readonly sessionId: string; readonly cwd: string; readonly sessionsDir?: string },
): Promise<void> {
  const iso = new Date(daemon.root.clock.now()).toISOString();
  const day = iso.slice(0, 10).replaceAll("-", "/");
  const stamp = iso.slice(0, ROLLOUT_STAMP_LENGTH).replaceAll(":", "-");
  const sessionsDir = rollout.sessionsDir ?? ".codex/sessions";
  const path = `${daemon.folders.harnessHome}/${sessionsDir}/${day}/rollout-${stamp}-${rollout.sessionId}.jsonl`;
  const meta = {
    timestamp: iso,
    type: "session_meta",
    payload: { id: rollout.sessionId, timestamp: iso, cwd: rollout.cwd, originator: "codex-tui" },
  };
  const reply = {
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: replyIn(rollout.sessionId) }],
    },
  };
  await Bun.write(path, `${JSON.stringify(meta)}\n${JSON.stringify(reply)}\n`);
}

/** The reply status reads for a seat, and whether it came from the seat's transcript or its screen. */
export async function replyOf(daemon: CodexDaemon, seat: string): Promise<Reply> {
  return unwrap(await daemon.host.status(seat)).lastAssistant;
}

/**
 * The newest reply status reads for the seat. Status looks the seat's transcript up as messaging
 * does, so a reply from a rollout says the lookup found that rollout as the seat's, and handed its
 * session on to be recorded.
 */
export function latestReply(daemon: CodexDaemon): Promise<Reply> {
  return replyOf(daemon, SEAT);
}

export async function isAlive(daemon: CodexDaemon): Promise<boolean> {
  return unwrap(await daemon.host.alive(SEAT)).isAlive;
}

/** Waits until the seat's process has exited, as the daemon sees it. */
export async function awaitSeatExited(daemon: CodexDaemon, seat: string): Promise<void> {
  await awaitValue(daemon, {
    probe: (): Promise<true | undefined> => goneProbe(daemon, seat),
    what: `${seat} gone`,
  });
}

export function awaitExited(daemon: CodexDaemon): Promise<void> {
  return awaitSeatExited(daemon, SEAT);
}

/** Waits until a survivor scan the test holds has been asked for. */
export async function awaitScanAsked(
  daemon: CodexDaemon,
  scan: { readonly asked: Promise<void> },
): Promise<void> {
  await awaitValue(daemon, {
    probe: (): Promise<true | undefined> => askedProbe(scan),
    what: "the start's survivor scan",
  });
}

/** The arguments the seat's newest process was started with. */
export function newestArgs(daemon: CodexDaemon): readonly string[] {
  return lastSpecOf(daemon.recording, SEAT).args;
}

/** The words a resume of `session` ends a launch's arguments in: the interactive `codex resume <id>`. */
export function resumeOf(session: string): readonly string[] {
  return ["resume", session];
}

/** The last words of a launch's arguments, which is where a resume puts its words. */
export function resumeWordsOf(args: readonly string[]): readonly string[] {
  return args.slice(-RESUME_WORD_COUNT);
}

/** What the seat's newest process was started as, and how many processes it has had. */
export function launches(daemon: CodexDaemon): { readonly count: number; readonly cwd: string } {
  const specs = daemon.recording.specs.filter((spec) => spec.env.TORAD_SEAT === SEAT);
  return { count: specs.length, cwd: lastSpecOf(daemon.recording, SEAT).cwd };
}

/** Stops the seat, then asks for a resume: what it answers says which session the row now names. */
export async function resumedAfterStop(daemon: CodexDaemon): ReturnType<SeatdClient["resume"]> {
  unwrap(await drive(daemon.root, daemon.host.stop(SEAT)));
  await awaitExited(daemon);
  return drive(daemon.root, daemon.host.resume(SEAT));
}

/** Moves the manual clock on by `ms`, a quarter second at a time, yielding to real I/O between. */
export async function advance(daemon: CodexDaemon, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= ADVANCE_STEP_MS) {
    daemon.root.clock.advance(Math.min(ADVANCE_STEP_MS, left));
    await Bun.sleep(1);
  }
}
