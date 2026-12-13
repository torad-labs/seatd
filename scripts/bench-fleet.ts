/** Opt-in source-daemon workload. See docs/fleet-reliability.md for what the numbers include. */
import { type ClientFailure, describeFailure } from "../packages/client/src/client-failure.ts";
import type { SeatdClient } from "../packages/client/src/seatd-client.ts";
import { isJsonObjectValue } from "../packages/protocol/src/field-readers.ts";
import { FLEET_CAPABILITY, type FleetRequest, readFleetReply } from "../packages/protocol/src/fleet.ts";
import type { JsonObject } from "../packages/protocol/src/json-value.types.ts";
import type { Result } from "../packages/protocol/src/protocol-result.ts";
import { withDaemon } from "./bench-fleet-daemon.ts";
import {
  alertReceived,
  Meter,
  MS_PER_SECOND,
  type Profile,
  profileOf,
  type Summary,
  USAGE,
} from "./bench-fleet-metrics.ts";
import { requireProof } from "./systemd-acceptance/systemd-scope-rig.ts";

const READ_MS = 100;
const WATCH_MS = 2000;
const GROUP_SIZE = 3;
const TASK = "bench-probe";
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function seat(index: number): string {
  return `bench-${index}`;
}

async function launch(host: SeatdClient, home: string, count: number, signal: AbortSignal): Promise<void> {
  // cat blocks on the terminal when idle and has no child of its own to outlive a hangup.
  const spawn = async (index: number): Promise<void> => {
    signal.throwIfAborted();
    const result = await host.spawn({
      seat: seat(index),
      episodeLabel: seat(index),
      provider: "/bin/cat",
      workDir: home,
    });
    if (!result.ok) {
      throw new Error(`Could not launch ${seat(index)}: ${describeFailure(result.error)}`);
    }
    if (index + 1 < count) {
      await spawn(index + 1);
    }
  };
  await spawn(0);
}

function fleet(client: SeatdClient, args: FleetRequest): Promise<Result<JsonObject, ClientFailure>> {
  return client.call("fleet", { args, read: readFleetReply });
}

async function assign(host: SeatdClient): Promise<number> {
  requireProof(host.hasCapability(FLEET_CAPABILITY), "The benchmark needs a daemon with fleet-v1");
  const reply = await fleet(host, {
    action: "assign",
    id: TASK,
    seat: seat(0),
    goal: "probe",
    criteria: "observed",
  });
  requireProof(reply.ok && isJsonObjectValue(reply.value.task), "Could not assign the synthetic task");
  const { attempt } = reply.value.task;
  requireProof(typeof attempt === "number", "Missing assignment attempt");
  return attempt;
}

/** An unrelated seat can wake the watch first. Continue from its cursor, never restarting the clock. */
async function observed(
  watcher: SeatdClient,
  after: string,
  state: string,
  start: number,
): Promise<number | null> {
  const timeoutMs = Math.ceil(start + WATCH_MS - performance.now());
  if (timeoutMs <= 0) {
    return null;
  }
  const reply = await fleet(watcher, { action: "watch", after, timeoutMs });
  if (!reply.ok || reply.value.isReset !== false || typeof reply.value.cursor !== "string") {
    return null;
  }
  if (alertReceived(reply.value, TASK, state)) {
    return performance.now() - start;
  }
  if (reply.value.cursor === after) {
    return null;
  }
  return observed(watcher, reply.value.cursor, state, start);
}

async function probe(
  host: SeatdClient,
  watcher: SeatdClient,
  attempt: number,
  index: number,
): Promise<number | null> {
  const snapshot = await fleet(watcher, { action: "snapshot" });
  if (!snapshot.ok || typeof snapshot.value.cursor !== "string") {
    return null;
  }
  let update: FleetRequest = { action: "block", id: TASK, attempt, reason: "fixture" };
  let state = "blocked";
  if (index % 2 === 1) {
    update = { action: "work", id: TASK, attempt };
    state = "working";
  }
  const start = performance.now();
  const [latency, result] = await Promise.all([
    observed(watcher, snapshot.value.cursor, state, start),
    fleet(host, update),
  ]);
  if (!result.ok) {
    return null;
  }
  return latency;
}

/** One call in flight per stream. A slow call delays its next tick instead of growing a queue. */
function paced(
  periodMs: number,
  remaining: () => number,
  sample: (index: number) => Promise<void>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let index = 0;
    const tick = (): void => {
      if (remaining() <= 0) {
        resolve();
        return;
      }
      const next = performance.now() + periodMs;
      void sample(index).then(() => {
        const delay = Math.min(remaining(), Math.ceil(next - performance.now()));
        setTimeout(tick, Math.max(0, delay));
      }, reject);
      index += 1;
    };
    tick();
  });
}

interface Clients {
  readonly host: SeatdClient;
  readonly watcher: SeatdClient;
  readonly status: SeatdClient;
  readonly list: SeatdClient;
  readonly input: SeatdClient;
}

interface Report extends Profile {
  readonly activeSeats: number;
  readonly elapsedMs: number;
  readonly isDisconnected: boolean;
  readonly operations: Readonly<Record<"status" | "list" | "write" | "alert", Summary>>;
}

async function measure(clients: Clients, profile: Profile, signal: AbortSignal): Promise<Report> {
  const { host, watcher, status, list, input } = clients;
  const attempt = await assign(host);
  const active = Array.from({ length: profile.seats }, (_, i) => i).filter((i) => i % GROUP_SIZE !== 1);
  const reads = new Meter();
  const lists = new Meter();
  const writes = new Meter();
  const alerts = new Meter();
  const start = performance.now();
  const end = start + profile.seconds * MS_PER_SECOND;
  const remaining = (): number => {
    if (signal.aborted || Object.values(clients).some((client) => !client.isOpen)) {
      return 0;
    }
    return Math.ceil(end - performance.now());
  };
  await Promise.all([
    paced(READ_MS, remaining, async (i) => {
      const name = seat(i % profile.seats);
      const before = performance.now();
      const result = await status.status(name);
      const ok = result.ok && result.value.seat === name && !result.value.process.hasExited;
      reads.recordSince(before, ok);
    }),
    paced(READ_MS, remaining, async () => {
      const before = performance.now();
      const result = await list.list();
      const ok =
        result.ok &&
        result.value.seats.length === profile.seats &&
        result.value.seats.every((s) => !s.hasExited);
      lists.recordSince(before, ok);
    }),
    paced(READ_MS, remaining, async (i) => {
      const target = active[i % active.length] ?? 0;
      const before = performance.now();
      const result = await input.write({ seat: seat(target), bytes: `sample-${i}\n` });
      writes.recordSince(before, result.ok);
    }),
    paced(MS_PER_SECOND, remaining, async (i) => {
      alerts.record(await probe(host, watcher, attempt, i));
    }),
  ]);
  const elapsedMs = performance.now() - start;
  return {
    ...profile,
    elapsedMs,
    activeSeats: active.length,
    isDisconnected: Object.values(clients).some((client) => !client.isOpen),
    operations: {
      status: reads.summary(elapsedMs),
      list: lists.summary(elapsedMs),
      write: writes.summary(elapsedMs),
      alert: alerts.summary(elapsedMs),
    },
  };
}

async function main(profile: Profile): Promise<void> {
  const controller = new AbortController();
  const interrupt = (): void => controller.abort();
  for (const name of SIGNALS) {
    process.on(name, interrupt);
  }
  try {
    const { signal } = controller;
    const { report, daemon } = await withDaemon(signal, async ({ home, connect }) => {
      const host = await connect();
      await launch(host, home, profile.seats, signal);
      const group = {
        host,
        watcher: await connect(),
        status: await connect(),
        list: await connect(),
        input: await connect(),
      };
      return measure(group, profile, signal);
    });
    const { isDisconnected, ...measurements } = report;
    const usage = daemon.resourceUsage();
    let daemonCpuUs: number | null = null;
    if (usage !== undefined) {
      daemonCpuUs = Number(usage.cpuTime.total);
    }
    const failed =
      isDisconnected ||
      daemon.exitCode !== 0 ||
      Object.values(report.operations).some((row) => row.errors > 0 || row.successes === 0);
    const result = {
      ...measurements,
      disconnected: isDisconnected,
      interrupted: signal.aborted,
      daemonExit: daemon.exitCode,
      daemonCpuUs,
      daemonMaxRssBytes: usage?.maxRSS ?? null,
    };
    console.log(JSON.stringify(result));
    if (failed || result.interrupted) {
      process.exitCode = 1;
    }
  } finally {
    for (const name of SIGNALS) {
      process.off(name, interrupt);
    }
  }
}

const options = Bun.argv.slice(2);
if (options.length === 1 && options[0] === "--help") {
  console.log(USAGE);
} else {
  await main(profileOf(options));
}
