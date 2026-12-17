import { afterAll, expect, test } from "@seatd/host/_linux-tests";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "./_plain-daemon.ts";

/*
 * A start refused at the seat limit right after another seat's start, as a person or a program starting seats one
 * after another does it, on an isolated daemon started from source and this host's own `systemd-run`. The first
 * seat's leader is then still `systemd-run` on its way into its scope for a few milliseconds, which is no proof it
 * left, so the refusal must leave that seat running. Each attempt is a fresh daemon limited to 1; the window is short
 * and comes by chance, so the test makes several.
 */

const SLEEPER = ["-c", "exec sleep 900"];
const ATTEMPTS = 5;
const LIMIT = 1;
const WAIT_MS = 20_000;
const POLL_MS = 50;
const TEST_MS = 180_000;
const CGROUP_SEGMENT_BREAK = /[/\n]/u;

const daemons: PlainDaemon[] = [];
const places: PlainPlace[] = [];
const scopes: string[] = [];

/** The process's cgroup record, or undefined once it has ended. */
async function cgroupOf(pid: number): Promise<string | undefined> {
  try {
    return await Bun.file(`/proc/${pid}/cgroup`).text();
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")) {
      return undefined;
    }
    throw error;
  }
}

function seatScopeIn(cgroup: string): string | undefined {
  return cgroup
    .split(CGROUP_SEGMENT_BREAK)
    .find((segment) => segment.startsWith("seatd-spawn-") && segment.endsWith(".scope"));
}

/** The scope this test runs in when it runs in a seat's, which no seat it starts settles in. */
const OWN_SCOPE: string | undefined = seatScopeIn((await cgroupOf(process.pid)) ?? "");

/** The seat scope the seat's program settles in, or undefined where it ended first. */
async function settledScopeOf(pid: number): Promise<string | undefined> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const cgroup = await cgroupOf(pid);
    if (cgroup === undefined) {
      return undefined;
    }
    const scope = seatScopeIn(cgroup);
    if (scope !== undefined && scope !== OWN_SCOPE) {
      return scope;
    }
    await Bun.sleep(POLL_MS);
  }
  return undefined;
}

async function limitedDaemon(): Promise<PlainDaemon> {
  const place = await plainPlace("private");
  places.push(place);
  const daemon = await bootPlainDaemon(place, Object.fromEntries([["SEATD_MAX_SEATS", String(LIMIT)]]));
  daemons.push(daemon);
  return daemon;
}

/** Whether the daemon lists the seat as running. */
async function isListedRunning(daemon: PlainDaemon, seat: string): Promise<boolean> {
  const listed = await daemon.host.list();
  if (!listed.ok) {
    throw new Error(`the list failed: ${JSON.stringify(listed.error)}`);
  }
  return listed.value.seats.some((row) => row.seat === seat && !row.hasExited && row.activity !== "dead");
}

/** One attempt: what became of the first seat once the second start was answered. */
async function attempt(): Promise<string> {
  const daemon = await limitedDaemon();
  const spawn = (seat: string): ReturnType<PlainDaemon["host"]["spawn"]> =>
    daemon.host.spawn({ seat, provider: "/bin/sh", extraArgs: SLEEPER, workDir: daemon.place.home });
  const first = await spawn("first");
  const second = await spawn("second");
  if (!first.ok) {
    return `the first start was refused: ${JSON.stringify(first.error)}`;
  }
  if (second.ok || !JSON.stringify(second.error).includes("SEAT_CAPACITY_EXHAUSTED")) {
    return "the second start was not refused for capacity";
  }
  const scope = await settledScopeOf(first.value.pid);
  if (scope === undefined) {
    return "the first seat's program ended";
  }
  scopes.push(scope);
  if (!(await isListedRunning(daemon, "first"))) {
    return "the first seat was ended";
  }
  await daemon.host.kill("first");
  return "the first seat runs on";
}

afterAll(async () => {
  for (const daemon of daemons) {
    await daemon.close();
  }
  if (scopes.length > 0) {
    await Bun.spawn(["systemctl", "--user", "stop", ...scopes], { stdout: "ignore", stderr: "ignore" })
      .exited;
  }
  for (const place of places) {
    await removePlace(place);
  }
});

test(
  "at a limit of 1, a start refused at once after another seat's start leaves that seat running in its scope",
  async () => {
    const outcomes: string[] = [];
    for (let index = 0; index < ATTEMPTS; index += 1) {
      outcomes.push(await attempt());
    }
    expect(outcomes).toEqual(Array.from({ length: ATTEMPTS }, () => "the first seat runs on"));
  },
  TEST_MS,
);
