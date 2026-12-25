import { expect, test } from "bun:test";
import type { ProcessEvent, ProcessEvents } from "@seatd/host/process-events.port";
import type { PipeProcessFrameBody } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { ProcessRecorder } from "./process-recorder.service.ts";

const PROGRAM = 10;
const HELPER = 11;
const TOOL = 12;
const SIGTERM = 15;
const BECOMES_MS = 100;
const LAST_NEWS_MS = 1000;

/** A clock that fires only what the test lets it reach. */
class Hand implements PipeTimer {
  time = 0;
  readonly #due = new Set<{ readonly at: number; fire(): void }>();

  now(): number {
    return this.time;
  }

  monotonicNow(): number {
    return this.time;
  }

  after(milliseconds: number, fire: () => void): () => void {
    const entry = { at: this.time + milliseconds, fire };
    this.#due.add(entry);
    return (): void => {
      this.#due.delete(entry);
    };
  }

  pass(milliseconds: number): void {
    this.time += milliseconds;
    for (const entry of this.#due) {
      if (entry.at <= this.time) {
        this.#due.delete(entry);
        entry.fire();
      }
    }
  }
}

interface Scene {
  readonly clock: Hand;
  readonly frames: string[];
  readonly recorder: ProcessRecorder;
  hear(event: ProcessEvent): void;
}

function say(frame: PipeProcessFrameBody, at: number | undefined): string {
  const how = [frame.code, frame.signal].filter((value) => value !== undefined && value !== null);
  return [at, frame.event, frame.pid, frame.command, frame.cwd, ...how].join(" ");
}

function scene(): Scene {
  const clock = new Hand();
  const frames: string[] = [];
  let told: (event: ProcessEvent) => void = (): void => undefined;
  const events: ProcessEvents = {
    coverage: "complete",
    follow: (_root: number, hear: (event: ProcessEvent) => void) => {
      told = hear;
      const stop = (): void => {
        told = (): void => undefined;
      };
      return { isWhole: true, stop };
    },
    close: (): void => undefined,
  };
  const recorder = new ProcessRecorder(events, PROGRAM, {
    record: (frame: PipeProcessFrameBody, at: number): void => {
      frames.push(say(frame, at));
    },
    timer: clock,
    signals: new Map([["SIGTERM", SIGTERM]]),
  });
  return { clock, frames, recorder, hear: (event: ProcessEvent): void => told(event) };
}

function started(pid: number, parent: number, command: string | null): ProcessEvent {
  return { kind: "started", pid, parent, command, workDir: "/w" };
}

test("a helper is told of as what it became, with when it started and how it ended, and again only as another program", () => {
  const { clock, frames, hear } = scene();
  hear({ ...started(HELPER, PROGRAM, "sh"), at: 5 });
  expect(frames).toEqual([]);
  hear({ kind: "replaced", pid: HELPER, command: "git", workDir: "/repo", at: 6 });
  hear({ kind: "exited", pid: HELPER, code: 1, signal: null, at: 9 });
  hear({ ...started(TOOL, PROGRAM, "sh"), at: 10 });
  clock.pass(BECOMES_MS);
  expect(frames.at(-1)).toBe(`10 started ${TOOL} sh /w`);
  hear({ kind: "exited", pid: TOOL, code: null, signal: SIGTERM, at: 200 });
  expect(frames).toEqual([
    `6 started ${HELPER} git /repo`,
    `9 exited ${HELPER} git /repo 1`,
    `10 started ${TOOL} sh /w`,
    `200 exited ${TOOL} sh /w SIGTERM`,
  ]);
  const later = scene();
  later.hear(started(HELPER, PROGRAM, "sh"));
  later.clock.pass(BECOMES_MS);
  later.hear({ kind: "replaced", pid: HELPER, command: "sh", workDir: "/w" });
  later.hear({ kind: "replaced", pid: HELPER, command: "node", workDir: "/w" });
  expect(later.frames).toEqual([`0 started ${HELPER} sh /w`, `${BECOMES_MS} started ${HELPER} node /w`]);
});

test("an unread child inherits its parent's program at birth, but an unread replacement does not", () => {
  const { frames, hear } = scene();
  hear(started(HELPER, PROGRAM, "make"));
  hear(started(TOOL, HELPER, null));
  hear({ kind: "exited", pid: TOOL, code: 0, signal: null });
  expect(frames).toEqual([`0 started ${TOOL} make /w`, `0 exited ${TOOL} make /w 0`]);
  hear({ kind: "replaced", pid: HELPER, command: null, workDir: null });
  expect(frames).toEqual([
    `0 started ${TOOL} make /w`,
    `0 exited ${TOOL} make /w 0`,
    `0 started ${HELPER}  /w`,
  ]);
});

test("a replacement whose folder may not be read, as one run with more rights, is told in the folder it had", () => {
  const { frames, hear } = scene();
  hear(started(HELPER, PROGRAM, "sh"));
  hear({ kind: "replaced", pid: HELPER, command: "sudo", workDir: null });
  hear({ kind: "exited", pid: HELPER, code: 0, signal: null });
  expect(frames).toEqual([`0 started ${HELPER} sudo /w`, `0 exited ${HELPER} sudo /w 0`]);
});

test("the program's end waits for the news before it, but not for news that never comes", async () => {
  const { clock, frames, hear, recorder } = scene();
  const end = recorder.end();
  hear(started(HELPER, PROGRAM, "sh"));
  hear({ kind: "exited", pid: PROGRAM, code: 0, signal: null });
  await end;
  // What it left running is told of too, and nothing after that.
  expect(frames).toEqual([`0 started ${HELPER} sh /w`]);
  hear({ kind: "exited", pid: HELPER, code: 0, signal: null });
  expect(frames).toHaveLength(1);

  const silent = scene();
  const late = silent.recorder.end();
  silent.clock.pass(LAST_NEWS_MS);
  await late;
  expect(clock.time).toBe(0);
});
