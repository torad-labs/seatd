import type { StreamCapability } from "@seatd/program/capabilities";
import { hostSignals } from "../composition/platform.ts";
import { DEFAULT_MAX_EVENTS, makeGap } from "./stream-channels.adapter.ts";
import { commandEnvironment, readCommandLine } from "./stream-command.policy.ts";
import type {
  ObserveStreamOptions,
  StreamCursorStore,
  StreamObservation,
  StreamPollBatch,
} from "./stream-observer.types.ts";
import { cursorOf } from "./stream-routing.policy.ts";

const STOP_GRACE_MS = 250;
const MAX_STDERR_CHARS = 4096;
/** Past this many undelivered rows the feed stops reading, so a fast producer waits on its pipe. */
const MAX_BUFFERED_ROWS = 1024;

interface CommandFeed {
  readonly run: string;
  readonly watch: string;
  readonly capability: StreamCapability;
  readonly child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  buffered: StreamObservation[];
  cursor: number;
  room: PromiseWithResolvers<void>;
  failure?: unknown;
}

const commandFeeds = new WeakMap<StreamCursorStore, Map<string, CommandFeed>>();

function ingest(feed: CommandFeed, line: string): void {
  if (line.trim() === "") {
    return;
  }
  const { capability, watch } = feed;
  const cursor = feed.cursor + 1;
  const row = readCommandLine(capability, line, { watch, cursor });
  feed.cursor = cursor;
  if (row !== undefined) {
    feed.buffered.push(row);
  }
}

async function tailOf(output: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let tail = "";
  for await (const bytes of output) {
    tail = (tail + decoder.decode(bytes, { stream: true })).slice(-MAX_STDERR_CHARS);
  }
  return tail.trim();
}

async function readLines(feed: CommandFeed): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const bytes of feed.child.stdout) {
    const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      ingest(feed, line);
    }
    if (feed.buffered.length >= MAX_BUFFERED_ROWS) {
      feed.room = Promise.withResolvers<void>();
      await feed.room.promise;
    }
  }
  ingest(feed, rest + decoder.decode());
}

/** Reads the producer to its end, and rejects when it breaks its contract or fails. */
async function supervise(feed: CommandFeed): Promise<void> {
  const { child, capability } = feed;
  const [stderr, exitCode] = await Promise.all([tailOf(child.stderr), child.exited, readLines(feed)]);
  if (exitCode !== 0) {
    throw new Error(`Command stream ${capability.id} exited with code ${exitCode}: ${stderr}`);
  }
}

function startCommandFeed({ run, capability, store }: ObserveStreamOptions): CommandFeed {
  // Its own process group, so that a shell's pipeline is stopped with the shell.
  const child = Bun.spawn([...(capability.cmd ?? [])], {
    ...(capability.cwd !== undefined && { cwd: capability.cwd }),
    env: commandEnvironment(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const { id: capId, source } = capability;
  const watch = crypto.randomUUID();
  const saved = store.readStreamCursor(run, capId);
  const cursor = saved?.cursor ?? 0;
  const buffered: StreamObservation[] = [];
  if (saved === undefined) {
    store.saveStreamCursor({ run, capId, source, watch, cursor });
  } else {
    buffered.push(makeGap(capability, cursor, cursor + 1, "Command stream restarted without replay"));
  }
  const room = Promise.withResolvers<void>();
  const feed: CommandFeed = {
    run,
    watch,
    capability,
    child,
    buffered,
    cursor: cursor + buffered.length,
    room,
  };
  void supervise(feed).catch((error: unknown) => {
    feed.failure = error;
  });
  return feed;
}

function pollCommandStream(options: ObserveStreamOptions): StreamPollBatch {
  const { store, run, capability, maxEvents = DEFAULT_MAX_EVENTS } = options;
  const { id: capId, source } = capability;
  const feeds = commandFeeds.get(store) ?? new Map<string, CommandFeed>();
  commandFeeds.set(store, feeds);
  const key = JSON.stringify([run, capId]);
  const feed = feeds.get(key) ?? startCommandFeed(options);
  feeds.set(key, feed);
  const saved = store.readStreamCursor(run, capId);
  if (saved?.watch === feed.watch) {
    feed.buffered = feed.buffered.filter((row) => cursorOf(row) > saved.cursor);
  }
  if (feed.buffered.length < MAX_BUFFERED_ROWS) {
    feed.room.resolve();
  }
  // What the producer said before it failed is delivered first.
  if (feed.buffered.length === 0 && feed.failure !== undefined) {
    throw feed.failure;
  }
  const observations = feed.buffered.slice(0, maxEvents);
  let { cursor } = feed;
  const last = observations.at(-1);
  if (last !== undefined && observations.length < feed.buffered.length) {
    cursor = cursorOf(last);
  }
  return { observations, cursorUpdate: { run, capId, source, watch: feed.watch, cursor } };
}

function signalGroup({ child, capability }: CommandFeed, signal: "SIGTERM" | "SIGKILL"): void {
  const isReaped = child.exitCode !== null || child.signalCode !== null;
  const delivery = hostSignals().signalGroup(
    { pgid: child.pid, leader: { kind: "child", isReaped } },
    signal,
  );
  if (delivery === "refused" || delivery === "unknown") {
    throw new Error(`Cannot stop command stream ${capability.id}: ${signal} was ${delivery}`);
  }
}

function takeFeeds(store: StreamCursorStore, run?: string): CommandFeed[] {
  const feeds = commandFeeds.get(store) ?? new Map<string, CommandFeed>();
  const taken: CommandFeed[] = [];
  for (const [key, feed] of feeds) {
    if (run === undefined || run === feed.run) {
      feeds.delete(key);
      taken.push(feed);
    }
  }
  return taken;
}

/** The coordinator is stopping and waits for nothing. */
function releaseCommandStreams(store: StreamCursorStore): void {
  for (const feed of takeFeeds(store)) {
    signalGroup(feed, "SIGTERM");
  }
}

/** Resolves once this run's producers have ended. */
async function retireCommandStreams(store: StreamCursorStore, run: string): Promise<void> {
  await Promise.all(
    takeFeeds(store, run).map(async (feed) => {
      signalGroup(feed, "SIGTERM");
      await Promise.race([feed.child.exited, Bun.sleep(STOP_GRACE_MS)]);
      signalGroup(feed, "SIGKILL");
      await feed.child.exited;
    }),
  );
}

export { pollCommandStream, releaseCommandStreams, retireCommandStreams };
