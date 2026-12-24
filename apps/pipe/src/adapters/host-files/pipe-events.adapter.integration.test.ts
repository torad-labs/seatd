import { expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { openPipeEventServer } from "./pipe-events.adapter.ts";

const MODE_RANGE = 0o1000;
const PRIVATE_DIR = 0o700;
const PRIVATE_SOCKET = 0o600;
const PUBLIC_DIR = 0o777;
const LONG_NAME_LENGTH = 50;
const LONG_NAME = "é".repeat(LONG_NAME_LENGTH);
const STARTED = '{"kind":"started","child":1,"pid":42}\n';
const CLOSED = '{"kind":"closed","code":0}\n';
const FULL_CHUNK_LENGTH = 16_384;
const FULL_CHUNK = "A".repeat(FULL_CHUNK_LENGTH);
const BURST_LINES = 15;
const FLOOD_LINES = 512;
const OBSERVER_LIMIT = 16;

function eventLine(seq: number, base64: string): string {
  return `${JSON.stringify({ kind: "data", child: 1, stream: "stdout", base64, seq })}\n`;
}

interface Fixture extends Disposable {
  readonly root: string;
  readonly directory: string;
  readonly path: string;
  readonly server: ReturnType<typeof openPipeEventServer>;
}

function fixture(): Fixture {
  const root = realpathSync(mkdtempSync("/tmp/pipe-events-"));
  const directory = `${root}/run`;
  const server = openPipeEventServer(directory);
  return {
    root,
    directory,
    path: `${directory}/events.sock`,
    server,
    [Symbol.dispose](): void {
      server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

interface Observer extends Disposable {
  readonly socket: Bun.Socket;
  readonly hasEof: boolean;
  read(length: number): Promise<string>;
  rest(): Promise<string>;
}

/** Wait for actual bytes or EOF; connect alone does not establish that the listener accepted us. */
async function observe(path: string): Promise<Observer> {
  const decoder = new TextDecoder();
  const closed = Promise.withResolvers<void>();
  let changed = Promise.withResolvers<void>();
  let received = "";
  let isClosed = false;
  let hasEof = false;
  const socket = await Bun.connect({
    unix: path,
    socket: {
      data(_socket: Bun.Socket, chunk: Uint8Array): void {
        received += decoder.decode(chunk, { stream: true });
        changed.resolve();
        changed = Promise.withResolvers<void>();
      },
      end(peer: Bun.Socket): void {
        hasEof = true;
        peer.end();
      },
      close(): void {
        received += decoder.decode();
        isClosed = true;
        changed.resolve();
        closed.resolve();
      },
      error(peer: Bun.Socket): void {
        peer.terminate();
      },
    },
  });
  const canRead = (length: number): boolean => isClosed || received.length >= length;
  return {
    socket,
    get hasEof(): boolean {
      return hasEof;
    },
    async read(length: number): Promise<string> {
      while (!canRead(length)) {
        await changed.promise;
      }
      const prefix = received.slice(0, length);
      received = received.slice(length);
      return prefix;
    },
    async rest(): Promise<string> {
      await closed.promise;
      return received;
    },
    [Symbol.dispose](): void {
      socket.terminate();
    },
  };
}

test("private observers receive replay and live lines exactly once through final EOF", async () => {
  using world = fixture();
  expect(lstatSync(world.directory).mode % MODE_RANGE).toBe(PRIVATE_DIR);
  expect(lstatSync(world.path).mode % MODE_RANGE).toBe(PRIVATE_SOCKET);
  expect(readdirSync(world.directory)).toEqual(["events.sock"]);
  world.server.publish(STARTED);
  using first = await observe(world.path);
  expect(await first.read(STARTED.length)).toBe(STARTED);
  const before = eventLine(2, "AQ==");
  world.server.publish(before);
  using late = await observe(world.path);
  expect(await late.read(STARTED.length + before.length)).toBe(STARTED + before);
  const live = '{"kind":"data","child":1,"stream":"stderr","base64":"Ag==","seq":3}\n';
  world.server.publish(live);
  world.server.publish(CLOSED);
  world.server.close();
  expect(await first.rest()).toBe(before + live + CLOSED);
  expect(await late.rest()).toBe(live + CLOSED);
  expect(first.hasEof).toBe(true);
  expect(late.hasEof).toBe(true);
  expect(readdirSync(world.root)).toEqual([]);
});

test("late subscribers see only whole recent lines within the record and byte limits", async () => {
  for (const { limit, keep, payload } of [
    { limit: "line", keep: 1024, payload: "AQ==" },
    { limit: "byte", keep: 7, payload: FULL_CHUNK },
  ]) {
    using world = fixture();
    const lines = Array.from({ length: keep + 2 }, (_, index) => eventLine(index + 1, payload));
    for (const line of lines) {
      world.server.publish(line);
    }
    using late = await observe(world.path);
    const replay = lines.slice(-keep).join("");
    expect(await late.read(replay.length), limit).toBe(replay);
    world.server.publish(CLOSED);
    world.server.close();
    expect(await late.rest(), limit).toBe(CLOSED);
  }
});

test("refuses collisions, unsafe parents and malformed or overlong paths without changes", () => {
  using world = fixture();
  symlinkSync(world.directory, `${world.root}/link`);
  writeFileSync(`${world.root}/file`, "keep");
  mkdirSync(`${world.root}/shared`);
  chmodSync(`${world.root}/shared`, PUBLIC_DIR);
  for (const path of [
    "relative",
    world.directory,
    `${world.root}/link`,
    `${world.root}/link/nested`,
    `${world.root}/file`,
    `${world.root}/shared/nested`,
    `${world.root}/missing/nested`,
    `${world.root}/./new`,
    `${world.root}/run/../new`,
    `${world.root}//new`,
    `${world.root}/new\0tail`,
    `${world.root}/${LONG_NAME}`,
  ]) {
    expect(() => openPipeEventServer(path)).toThrow();
  }
  expect(readFileSync(`${world.root}/file`, "utf8")).toBe("keep");
  expect(lstatSync(world.path).isSocket()).toBe(true);
  expect(readdirSync(world.root).sort()).toEqual(["file", "link", "run", "shared"]);
});

test("shutdown leaves a replacement at the socket name and unrelated files alone", () => {
  using world = fixture();
  renameSync(world.path, `${world.path}.moved`);
  writeFileSync(world.path, "keep");
  world.server.close();
  expect(readFileSync(world.path, "utf8")).toBe("keep");
  expect(lstatSync(`${world.path}.moved`).isSocket()).toBe(true);
});

test("shutdown never removes a replacement directory even if it is empty", () => {
  using world = fixture();
  renameSync(world.directory, `${world.directory}.moved`);
  mkdirSync(world.directory);
  world.server.close();
  expect(readdirSync(world.directory)).toEqual([]);
});

test("the limit rejects excess clients and a writer loses only its own subscription", async () => {
  using world = fixture();
  world.server.publish(STARTED);
  using writer = await observe(world.path);
  using quitter = await observe(world.path);
  expect(await writer.read(STARTED.length)).toBe(STARTED);
  expect(await quitter.read(STARTED.length)).toBe(STARTED);
  using lifetime = new DisposableStack();
  const others: Observer[] = [];
  for (let count = 2; count < OBSERVER_LIMIT; count += 1) {
    others.push(lifetime.use(await observe(world.path)));
    expect(await others.at(-1)?.read(STARTED.length)).toBe(STARTED);
  }
  using excess = await observe(world.path);
  expect(await excess.rest()).toBe("");
  expect(writer.socket.write("not input\n")).toBePositive();
  expect(await writer.rest()).toBe("");
  quitter.socket.end();
  expect(await quitter.rest()).toBe("");
  using replacement = await observe(world.path);
  expect(await replacement.read(STARTED.length)).toBe(STARTED);
  world.server.publish(CLOSED);
  world.server.close();
  expect(await replacement.rest()).toBe(CLOSED);
  for (const peer of others) {
    expect(await peer.rest()).toBe(CLOSED);
  }
});

test("a temporary backlog drains in order before shutdown delivers EOF", async () => {
  using world = fixture();
  world.server.publish(STARTED);
  using reader = await observe(world.path);
  expect(await reader.read(STARTED.length)).toBe(STARTED);
  reader.socket.pause();
  const burst = Array.from({ length: BURST_LINES }, (_, index) => eventLine(index + 2, FULL_CHUNK));
  for (const line of burst) {
    world.server.publish(line);
  }
  world.server.publish(CLOSED);
  world.server.close();
  reader.socket.resume();
  await world.server.drained;
  expect(await reader.rest()).toBe(burst.join("") + CLOSED);
  expect(reader.hasEof).toBe(true);
});

test("a stalled observer is disconnected while another keeps receiving every line", async () => {
  using world = fixture();
  world.server.publish(STARTED);
  using slow = await observe(world.path);
  using fast = await observe(world.path);
  expect(await slow.read(STARTED.length)).toBe(STARTED);
  expect(await fast.read(STARTED.length)).toBe(STARTED);
  slow.socket.pause();
  let total = 0;
  for (let index = 0; index < FLOOD_LINES; index += 1) {
    const line = eventLine(index + 2, FULL_CHUNK);
    world.server.publish(line);
    total += line.length;
    expect(await fast.read(line.length)).toBe(line);
  }
  slow.socket.resume();
  expect((await slow.rest()).length).toBeLessThan(total);
  world.server.publish(CLOSED);
  world.server.close();
  expect(await fast.rest()).toBe(CLOSED);
});
