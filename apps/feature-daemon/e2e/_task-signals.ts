import { expect } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { createCleanups } from "./_cleanups.ts";
import { type JsonReply, jsonOf, seatdAt } from "./_cli.ts";
import { type BootedDaemon, connectRaw } from "./_harness.ts";

const cleanups = createCleanups();

const EPISODE = "487d29fc-3979-4022-926b-ba35cc9ca1c4";
const SEAT = "private-seat-name";
const FIELDS = {
  episode: "episode_id",
  task: "task_id",
  parent: "parent_task_id",
  event: "event_id",
  timestamp: "timestamp_ms",
} as const;

async function cli(daemon: BootedDaemon, ...words: string[]): Promise<JsonReply> {
  const run = await seatdAt(daemon.home.rootDir, ["task-signals", ...words, "--json"]);
  expect(run.stderr).toBe("");
  return jsonOf(run);
}

async function fleet(daemon: BootedDaemon, ...args: string[]): Promise<JsonReply> {
  const run = await seatdAt(daemon.home.rootDir, ["fleet", ...args, "--json"]);
  expect(run.stderr).toBe("");
  return jsonOf(run);
}

async function enable(
  daemon: BootedDaemon,
  seat: string,
  ...options: string[]
): Promise<{ event: Record<string, unknown>; id: string; first: string }> {
  const reply = await cli(daemon, seat, "enable", EPISODE, "worker", ...options);
  expect(reply).toMatchObject({ ok: true, command: "taskSignals" });
  const event = reply.result;
  if (typeof event?.task_id !== "string" || typeof event.event_id !== "string") {
    throw new Error("a task needs its own task and event ids");
  }
  return { event, id: event.task_id, first: event.event_id };
}

async function wire(
  daemon: BootedDaemon,
  token = daemon.hostToken,
): Promise<(args: JsonObject) => Promise<JsonObject>> {
  const raw = await connectRaw(daemon.root.config.socketPath, token);
  cleanups.add(() => raw.close());
  return (args: JsonObject) => {
    raw.send({ verb: "taskSignals", args });
    return raw.next();
  };
}

export { cleanups, cli, EPISODE, enable, FIELDS, fleet, SEAT, wire };
