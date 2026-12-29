import type { ClientFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { connectToDaemon } from "../cli/fleet-connection.adapter.ts";
import type { TopFrame } from "./top-frame.types.ts";
import type { Live, TopRun } from "./top-live.types.ts";
import { readTop } from "./top-reading.service.ts";
import { sampled } from "./top-samples.policy.ts";

/*
 * What `seatd top` reads of the daemon each time it looks: the seats, and the status of the seat whose panel is open,
 * over one connection kept between readings and made again after it failed.
 */

/** The most readings a sparkline keeps. */
const MOST_SAMPLES = 200;
const MS_PER_SECOND = 1000;

function everyText(run: TopRun): string {
  return `${run.command.intervalMs / MS_PER_SECOND}s`;
}

/** Drops a connection that failed, so the next reading connects again; a refusal leaves it be. */
function lostWith(run: TopRun, live: Live, failure: ClientFailure): void {
  live.lost = `lost the daemon: ${failure.reason}; reconnecting every ${everyText(run)}`;
  if (failure.kind !== "refused") {
    live.client?.close();
    live.client = undefined;
  }
}

async function clientOf(run: TopRun, live: Live): Promise<SeatdClient | undefined> {
  if (live.client !== undefined) {
    return live.client;
  }
  const connected = await connectToDaemon({ env: run.environment.env, rootFlag: run.rootFlag });
  if (!connected.ok) {
    live.lost = `the daemon is not answering: ${connected.error.reason}; trying again every ${everyText(run)}`;
    return undefined;
  }
  live.client = connected.value;
  return live.client;
}

/**
 * The status of the seat whose panel is open, read again so the panel shows it as it is now, a refusal included. A
 * connection that failed leaves the panel be: the next reading says so and connects again.
 */
async function readStatus(live: Live, client: SeatdClient): Promise<void> {
  const { mode } = live.view.state;
  if (mode.kind !== "status") {
    return;
  }
  const { seat } = mode;
  const read = await client.status(seat);
  const { mode: open } = live.view.state;
  if (open.kind !== "status" || open.seat !== seat) {
    return;
  }
  if (read.ok || read.error.kind === "refused") {
    live.view = { ...live.view, status: { seat, read } };
  }
}

function took(live: Live, frame: TopFrame): void {
  const samples = sampled(live.view.samples, { at: frame.at, usage: frame.usageReply, most: MOST_SAMPLES });
  live.view = { ...live.view, frame, samples };
  live.lost = undefined;
}

async function refresh(run: TopRun, live: Live): Promise<void> {
  const client = await clientOf(run, live);
  if (client === undefined) {
    return;
  }
  const read = await readTop(client, { places: live.places, home: run.environment.env.HOME, now: Date.now });
  if (!read.ok) {
    lostWith(run, live, read.error);
    return;
  }
  took(live, read.value);
  await readStatus(live, client);
}

export { readStatus, refresh };
