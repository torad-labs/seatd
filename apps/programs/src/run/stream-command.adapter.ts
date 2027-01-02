import type { StreamCapability } from "@seatd/program/capabilities";
import { hostSignals } from "../composition/platform.ts";
import { throughPipe } from "./program-pipe.adapter.ts";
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
const MAX_LINE_CHARS = 262_144;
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

function checkLineLength(capability: StreamCapability, length: number): void {
  if (length > MAX_LINE_CHARS) {
    throw new Error(
      `Command stream ${capability.id} exceeded the ${String(MAX_LINE_CHARS)}-character NDJSON line limit`,
    );
  }
}

async function readLines(feed: CommandFeed): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const bytes of feed.child.stdout) {
    const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      checkLineLength(feed.capability, line.length);
      ingest(feed, line);
    }
    checkLineLength(feed.capability, rest.length);
    if (feed.buffered.length >= MAX_BUFFERED_ROWS) {
      feed.room = Promise.withResolvers<void>();
      await feed.room.promise;
    }
  }
  const trailing = rest + decoder.decode();
  checkLineLength(feed.capability, trailing.length);
  ingest(feed, trailing);
}

async function readLinesOrStop(feed: CommandFeed): Promise<void> {
  try {
    await readLines(feed);
  } catch (error) {
    let stopFailure: unknown;
    stopFeedInBackground(feed, (failure) => {
      stopFailure = failure;
    });
    if (stopFailure !== undefined) {
      throw new Error(`${String(error)} (${String(stopFailure)})`, { cause: error });
    }
    throw error;
  }
}

/** Reads the producer to its end, and rejects when it breaks its contract or fails. */
async function supervise(feed: CommandFeed): Promise<void> {
  const { child, capability } = feed;
  const [stderr, exitCode] = await Promise.all([tailOf(child.stderr), child.exited, readLinesOrStop(feed)]);
  if (exitCode !== 0) {
    throw new Error(`Command stream ${capability.id} exited with code ${exitCode}: ${stderr}`);
  }
}

function startCommandFeed(root: string, { run, capability, store }: ObserveStreamOptions): CommandFeed {
  const { cmd, cwd } = throughPipe(root, {
    argv: capability.cmd ?? [],
    cwd: capability.cwd,
    hasInput: false,
    isStoppedAsGroup: true,
  });
  // Its own process group, so that a shell's pipeline is stopped with the shell and the launcher.
  const child = Bun.spawn(cmd, {
    cwd,
    env: commandEnvironment(Bun.env),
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

function pollCommandStream(root: string, options: ObserveStreamOptions): StreamPollBatch {
  const { store, run, capability, maxEvents = DEFAULT_MAX_EVENTS } = options;
  const { id: capId, source } = capability;
  const feeds = commandFeeds.get(store) ?? new Map<string, CommandFeed>();
  commandFeeds.set(store, feeds);
  const key = JSON.stringify([run, capId]);
  const feed = feeds.get(key) ?? startCommandFeed(root, options);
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

function deliverGroupSignal(
  { child, capability }: CommandFeed,
  signal: "SIGTERM" | "SIGKILL",
): Error | undefined {
  const isReaped = child.exitCode !== null || child.signalCode !== null;
  const delivery = hostSignals().signalGroup(
    { pgid: child.pid, leader: { kind: "child", isReaped } },
    signal,
  );
  if (delivery === "refused" || delivery === "unknown") {
    return new Error(`Cannot stop command stream ${capability.id}: ${signal} was ${delivery}`);
  }
  return undefined;
}

function stopFeedInBackground(feed: CommandFeed, onError: (error: unknown) => void): void {
  if (feed.child.exitCode !== null || feed.child.signalCode !== null) {
    return;
  }
  try {
    const termError = deliverGroupSignal(feed, "SIGTERM");
    if (termError !== undefined) {
      onError(termError);
    }
  } catch (error) {
    onError(error);
  }
  const killTimer = setTimeout(() => {
    if (feed.child.exitCode === null && feed.child.signalCode === null) {
      try {
        const killError = deliverGroupSignal(feed, "SIGKILL");
        if (killError !== undefined) {
          onError(killError);
        }
      } catch (error) {
        onError(error);
      }
    }
  }, STOP_GRACE_MS);
  killTimer.unref();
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
function releaseCommandStreams(store: StreamCursorStore, options?: { onError?(error: unknown): void }): void {
  for (const feed of takeFeeds(store)) {
    stopFeedInBackground(feed, (error) => {
      if (options?.onError === undefined) {
        feed.failure ??= error;
      } else {
        options.onError(error);
      }
    });
  }
}

async function retireOneFeed(feed: CommandFeed): Promise<Error | undefined> {
  const termError = deliverGroupSignal(feed, "SIGTERM");
  await Promise.race([feed.child.exited, Bun.sleep(STOP_GRACE_MS)]);
  const killError = deliverGroupSignal(feed, "SIGKILL");
  if (killError === undefined) {
    await Promise.race([feed.child.exited, Bun.sleep(STOP_GRACE_MS)]);
  }
  return termError ?? killError;
}

/** Resolves once this run's producers have ended. */
async function retireCommandStreams(store: StreamCursorStore, run: string): Promise<void> {
  const failures = (await Promise.all(takeFeeds(store, run).map(retireOneFeed))).filter(
    (failure): failure is Error => failure !== undefined,
  );
  const [first] = failures;
  if (first !== undefined) {
    if (failures.length === 1) {
      throw first;
    }
    throw new AggregateError(failures, first.message);
  }
}

export { MAX_LINE_CHARS, pollCommandStream, releaseCommandStreams, retireCommandStreams };
