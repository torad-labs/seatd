import { expect, test } from "bun:test";
import type { ProcessEvent, ProcessEvents } from "@seatd/host/process-events.port";
import type { ProcessEventsReply, ProcessEventsRequest, ToldProcess } from "@seatd/protocol/process-events";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { daemonProcessEvents } from "./daemon-process-events.service.ts";

const LAUNCHER = 10;
const PROGRAM = 11;
const HELPER = 12;
const TOOL = 13;

const AT_ONCE: PipeTimer = {
  now: () => 0,
  monotonicNow: () => 0,
  after: (_milliseconds: number, fire: () => void): (() => void) => {
    queueMicrotask(fire);
    return (): void => undefined;
  },
};

function started(pid: number, parent: number): ToldProcess {
  return { kind: "started", pid, parent, command: "sh", workDir: "/", at: 1 };
}

function exited(pid: number): ToldProcess {
  return { kind: "exited", pid, code: 0, signal: null, at: 1 };
}

/** A daemon that gives these answers in turn, and then none until the test ends. */
class Answers {
  readonly asked: ProcessEventsRequest[] = [];
  readonly #replies: (ProcessEventsReply | undefined)[];
  readonly #spent = Promise.withResolvers<void>();

  constructor(replies: readonly (ProcessEventsReply | undefined)[]) {
    this.#replies = [...replies];
  }

  get spent(): Promise<void> {
    return this.#spent.promise;
  }

  readonly ask = (request: ProcessEventsRequest): Promise<ProcessEventsReply | undefined> => {
    this.asked.push(request);
    if (this.#replies.length === 0) {
      this.#spent.resolve();
      return new Promise(() => undefined);
    }
    return Promise.resolve(this.#replies.shift());
  };
}

async function open(
  answers: Answers,
  options: { timer?: PipeTimer; failed?(error: unknown): void } = {},
): Promise<ProcessEvents> {
  const events = await daemonProcessEvents({
    ask: answers.ask,
    root: LAUNCHER,
    timer: AT_ONCE,
    closed: (): void => undefined,
    failed: (error: unknown): void => {
      throw error;
    },
    ...options,
  });
  if (events === undefined) {
    throw new Error("the daemon told nothing");
  }
  return events;
}

function reply(watch: string, events: readonly ToldProcess[]): ProcessEventsReply {
  return { watch, next: events.length, there: events.length, coverage: "complete", events };
}

function told(heard: readonly ProcessEvent[]): readonly string[] {
  return heard.map(({ kind, pid }) => `${kind} ${pid}`);
}

test("only what descends from the program is told of, and what was there before it was followed", async () => {
  const answers = new Answers([
    reply("a", [started(PROGRAM, LAUNCHER), started(HELPER, LAUNCHER)]),
    reply("a", [started(TOOL, PROGRAM), exited(HELPER), exited(PROGRAM)]),
    reply("a", [exited(TOOL)]),
  ]);
  const events = await open(answers);
  const heard: ProcessEvent[] = [];
  events.follow(PROGRAM, (event) => heard.push(event));
  await answers.spent;
  expect(told(heard)).toEqual([`started ${TOOL}`, `exited ${PROGRAM}`, `exited ${TOOL}`]);
  expect(answers.asked[1]).toEqual({ root: LAUNCHER, watch: "a", after: 2 });
  events.close();
});

test("a program that had ended before it was followed is told of whole, and not an earlier one of its pid", async () => {
  const answers = new Answers([
    reply("a", []),
    reply("a", [
      started(PROGRAM, LAUNCHER),
      exited(PROGRAM),
      started(PROGRAM, LAUNCHER),
      started(TOOL, PROGRAM),
      exited(TOOL),
      exited(PROGRAM),
    ]),
  ]);
  const events = await open(answers);
  await answers.spent;
  const heard: ProcessEvent[] = [];
  events.follow(PROGRAM, (event) => heard.push(event));
  expect(told(heard)).toEqual([`started ${TOOL}`, `exited ${TOOL}`, `exited ${PROGRAM}`]);
  events.close();
});

test("after a daemon restarts, what is gone has ended and what is new has started", async () => {
  const answers = new Answers([
    reply("a", [started(PROGRAM, LAUNCHER), started(HELPER, PROGRAM)]),
    undefined,
    reply("b", [started(PROGRAM, LAUNCHER), started(TOOL, PROGRAM)]),
  ]);
  const events = await open(answers);
  const heard: ProcessEvent[] = [];
  events.follow(PROGRAM, (event) => heard.push(event));
  await answers.spent;
  expect(told(heard)).toEqual([`started ${HELPER}`, `exited ${HELPER}`, `started ${TOOL}`]);
  events.close();
});

test("a process on a later page of what a new watch found has not ended", async () => {
  const page = { watch: "b", there: 2, coverage: "complete" } as const;
  const answers = new Answers([
    reply("a", [started(PROGRAM, LAUNCHER), started(HELPER, PROGRAM), started(TOOL, PROGRAM)]),
    { ...page, next: 1, events: [started(PROGRAM, LAUNCHER)] },
    { ...page, next: 2 + 1, events: [started(HELPER, PROGRAM), exited(HELPER)] },
  ]);
  const events = await open(answers);
  const heard: ProcessEvent[] = [];
  events.follow(PROGRAM, (event) => heard.push(event));
  await answers.spent;
  expect(told(heard)).toEqual([`started ${HELPER}`, `started ${TOOL}`, `exited ${TOOL}`, `exited ${HELPER}`]);
  events.close();
});

test("the pages of what a watch found are asked for at once, before a program that ends could cut them off", async () => {
  const page = { watch: "a", there: 2, coverage: "complete" } as const;
  const answers = new Answers([
    { ...page, next: 1, events: [started(PROGRAM, LAUNCHER)] },
    { ...page, next: 2, events: [started(HELPER, PROGRAM)] },
  ]);
  const never: PipeTimer = { ...AT_ONCE, after: () => () => undefined };
  const events = await open(answers, { timer: never });
  const heard: ProcessEvent[] = [];
  events.follow(PROGRAM, (event) => heard.push(event));
  await Bun.sleep(1);
  expect(told(heard)).toEqual([`started ${HELPER}`]);
  expect(answers.asked).toHaveLength(2);
  events.close();
});

test("a daemon that no longer hears of processes ends the watch, and no process with it", async () => {
  const answers = new Answers([
    reply("a", [started(PROGRAM, LAUNCHER), started(HELPER, PROGRAM)]),
    { watch: "", next: 0, there: 0, coverage: "none", events: [] },
  ]);
  const failed = Promise.withResolvers<unknown>();
  const events = await open(answers, { failed: failed.resolve });
  const heard: ProcessEvent[] = [];
  events.follow(PROGRAM, (event) => heard.push(event));
  expect(String(await failed.promise)).toContain("no processes");
  expect(told(heard)).toEqual([`started ${HELPER}`]);
  events.close();
});

test("a daemon that hears nothing of its host, or does not answer, gives no events", async () => {
  const silent = { watch: "", next: 0, there: 0, coverage: "none", events: [] } as const;
  for (const answer of [silent, undefined]) {
    const { ask } = new Answers([answer]);
    const events = daemonProcessEvents({
      ask,
      root: LAUNCHER,
      timer: AT_ONCE,
      closed: (): void => undefined,
      failed: (): void => undefined,
    });
    expect(await events).toBeUndefined();
  }
});
