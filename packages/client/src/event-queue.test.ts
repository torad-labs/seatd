import { describe, expect, test } from "bun:test";
import { EventQueue } from "./event-queue.ts";

interface Tick {
  readonly seq: number;
}

async function takeAll(queue: EventQueue<Tick>): Promise<readonly Tick[]> {
  const taken: Tick[] = [];
  for await (const tick of queue.events()) {
    taken.push(tick);
  }
  return taken;
}

describe("replacement event readers", () => {
  test("a replacement reader finishes the old reader and owns later events", async () => {
    const queue = new EventQueue<Tick>();
    const first = queue.events();
    const firstRead = first.next();
    const second = queue.events();
    const secondRead = second.next();
    expect(await firstRead).toEqual({ done: true, value: undefined });
    queue.push({ seq: 1 });
    expect(await secondRead).toEqual({ done: false, value: { seq: 1 } });
    queue.end();
    expect(await second.next()).toEqual({ done: true, value: undefined });
  });
});

describe("the event queue", () => {
  test("events pushed before anyone reads are buffered, not dropped", async () => {
    const queue = new EventQueue<Tick>();
    queue.push({ seq: 1 });
    queue.push({ seq: 2 });
    queue.end();
    expect(await takeAll(queue)).toEqual([{ seq: 1 }, { seq: 2 }]);
  });

  test("a reader waiting on an empty queue is handed the next event", async () => {
    const queue = new EventQueue<Tick>();
    const iterator = queue.events();
    const waiting = iterator.next();
    queue.push({ seq: 1 });
    expect(await waiting).toEqual({ done: false, value: { seq: 1 } });
  });

  test("ending the queue finishes a reader that is waiting", async () => {
    const queue = new EventQueue<Tick>();
    const iterator = queue.events();
    const waiting = iterator.next();
    queue.end();
    expect(await waiting).toEqual({ done: true, value: undefined });
  });

  test("whatever was buffered is handed over before the end", async () => {
    const queue = new EventQueue<Tick>();
    queue.push({ seq: 1 });
    queue.end();
    expect(await takeAll(queue)).toEqual([{ seq: 1 }]);
  });

  test("an event pushed after the end is ignored", async () => {
    const queue = new EventQueue<Tick>();
    queue.end();
    queue.push({ seq: 1 });
    expect(await takeAll(queue)).toEqual([]);
  });

  test("ending twice is the same as ending once", async () => {
    const queue = new EventQueue<Tick>();
    queue.end();
    queue.end();
    expect(await takeAll(queue)).toEqual([]);
  });

  test("events keep their arrival order across waiting and buffering", async () => {
    const queue = new EventQueue<Tick>();
    const taken = takeAll(queue);
    queue.push({ seq: 1 });
    queue.push({ seq: 2 });
    queue.push({ seq: 3 });
    queue.end();
    expect(await taken).toEqual([{ seq: 1 }, { seq: 2 }, { seq: 3 }]);
  });
});
