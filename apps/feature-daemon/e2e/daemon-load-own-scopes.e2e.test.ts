import { afterAll, expect, test } from "@seatd/host/_linux-tests";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "./_plain-daemon.ts";

/*
 * A daemon counts against its seat limit, and names in a capacity refusal, only the seat scopes its own root
 * started; a scope whose name says nothing of its root counts for the daemon of the default root alone
 * (19-contracts.md, sections 10.2 and 10.4). Every daemon is an isolated one started from source on a place of its
 * own under /tmp. The machine's other seat scopes stay live meanwhile, and none of them is counted by a daemon of a
 * private root either. The test stops only the scopes it started.
 */

const SLEEPER = ["-c", "exec sleep 900"];
/** A seat that outlives its daemon: it ignores the hangup the daemon's end sends its terminal. */
const SURVIVOR = ["-c", "trap '' HUP; exec sleep 900"];
const SCOPE_UNIT = /seatd-spawn-[A-Za-z0-9_.-]+?[.]scope/gu;
const OTHER_SEATS = 3;
const LIMIT = 2;
const WAIT_MS = 20_000;
const POLL_MS = 100;
const TEST_MS = 90_000;
const HEX_DIGITS = 8;
const CGROUP_SEGMENT_BREAK = /[/\n]/u;

interface Seat {
  readonly name: string;
  readonly scope: string;
}

const started: string[] = [];
const daemons: PlainDaemon[] = [];
const places: PlainPlace[] = [];
const unmarked: Bun.Subprocess[] = [];

/** The seatd-spawn scope a pid runs in, if any. */
async function scopeNamedFor(pid: number): Promise<string | undefined> {
  let cgroup = "";
  try {
    cgroup = await Bun.file(`/proc/${pid}/cgroup`).text();
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH"))) {
      throw error;
    }
    return undefined;
  }
  return cgroup
    .split(CGROUP_SEGMENT_BREAK)
    .find((segment) => segment.startsWith("seatd-spawn-") && segment.endsWith(".scope"));
}

/** The scope this test runs in when it runs in a seat's, which no seat it starts settles in. */
const OWN_SCOPE: string | undefined = await scopeNamedFor(process.pid);

/**
 * The scope a seat settles in: its spawn answers the pid of systemd-run, which starts in the daemon's own scope,
 * moves itself into the new one and then becomes the program.
 */
async function scopeOf(pid: number): Promise<string> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const scope = await scopeNamedFor(pid);
    if (scope !== undefined && scope !== OWN_SCOPE) {
      return scope;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`pid ${pid} ran in no seat scope of its own`);
}

/** Every seat scope a refusal names, each once. */
function scopesNamedIn(refusal: string): string[] {
  return [...new Set(refusal.match(SCOPE_UNIT) ?? [])];
}

async function daemonOn(place: PlainPlace, limit: number): Promise<PlainDaemon> {
  const daemon = await bootPlainDaemon(place, Object.fromEntries([["SEATD_MAX_SEATS", String(limit)]]));
  daemons.push(daemon);
  return daemon;
}

async function placeOf(kind: "private" | "default"): Promise<PlainPlace> {
  const place = await plainPlace(kind);
  places.push(place);
  return place;
}

/** Spawns a seat, and answers its scope when it was admitted or the refusal's words when it was not. */
async function spawn(
  daemon: PlainDaemon,
  seat: { readonly name: string; readonly args: readonly string[] },
): Promise<{ readonly seat?: Seat; readonly refusal?: string }> {
  const spawned = await daemon.host.spawn({
    seat: seat.name,
    provider: "/bin/sh",
    extraArgs: seat.args,
    workDir: daemon.place.home,
  });
  if (!spawned.ok) {
    return { refusal: JSON.stringify(spawned.error) };
  }
  const scope = await scopeOf(spawned.value.pid);
  started.push(scope);
  return { seat: { name: seat.name, scope } };
}

async function admitted(daemon: PlainDaemon, name: string, args: readonly string[] = SLEEPER): Promise<Seat> {
  const { seat, refusal } = await spawn(daemon, { name, args });
  if (seat === undefined) {
    throw new Error(`${name} was refused: ${refusal}`);
  }
  return seat;
}

/** The words of a seat's refusal for capacity; a seat admitted, or refused for anything else, fails the test. */
async function refused(daemon: PlainDaemon, name: string): Promise<string> {
  const { refusal } = await spawn(daemon, { name, args: SLEEPER });
  if (refusal === undefined || !refusal.includes("SEAT_CAPACITY_EXHAUSTED")) {
    throw new Error(`${name} was not refused for capacity: ${refusal ?? "it was admitted"}`);
  }
  return refusal;
}

/** A scope named as every seat scope was before scopes named their root, around a program that only sleeps. */
async function unmarkedScope(): Promise<string> {
  const unit = `seatd-spawn-e2e-unmarked-${crypto.randomUUID().replaceAll("-", "").slice(0, HEX_DIGITS)}.scope`;
  started.push(unit);
  unmarked.push(
    Bun.spawn(["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "--", "sleep", "900"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }),
  );
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const isActive = await Bun.spawn(["systemctl", "--user", "is-active", "--quiet", unit]).exited;
    if (isActive === 0) {
      return unit;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`the scope ${unit} did not start`);
}

afterAll(async () => {
  for (const daemon of daemons) {
    await daemon.close();
  }
  if (started.length > 0) {
    await Bun.spawn(["systemctl", "--user", "stop", ...started], { stdout: "ignore", stderr: "ignore" })
      .exited;
  }
  for (const child of unmarked) {
    child.kill("SIGKILL");
  }
  for (const place of places) {
    await removePlace(place);
  }
});

test(
  "a daemon limited to 2 starts 2 while another root runs 3, and its refusal names none of the other root's scopes",
  async () => {
    const other = await daemonOn(await placeOf("private"), OTHER_SEATS + 1);
    const theirs: Seat[] = [];
    for (let index = 0; index < OTHER_SEATS; index += 1) {
      theirs.push(await admitted(other, `other-${index}`));
    }
    const limited = await daemonOn(await placeOf("private"), LIMIT);
    await admitted(limited, "own-0");
    await admitted(limited, "own-1");
    const refusal = await refused(limited, "own-2");
    expect(scopesNamedIn(refusal).filter((scope) => theirs.some((seat) => seat.scope === scope))).toEqual([]);
    // The other root's daemon still has a place of its own beside the limited one's two.
    await admitted(other, `other-${OTHER_SEATS}`);
  },
  TEST_MS,
);

test(
  "a scope of its own root left by a restart counts until it ends, and only those are named to reclaim",
  async () => {
    const place = await placeOf("private");
    const first = await daemonOn(place, LIMIT);
    const survivor = await admitted(first, "old-0", SURVIVOR);
    await first.kill();
    const next = await daemonOn(place, LIMIT);
    await admitted(next, "new-0");
    const refusal = await refused(next, "new-1");
    expect(scopesNamedIn(refusal)).toEqual([survivor.scope]);
    await Bun.spawn(["systemctl", "--user", "stop", survivor.scope]).exited;
    await admitted(next, "new-2");
  },
  TEST_MS,
);

test(
  "a scope that names no root counts for the daemon of the default root, and not for a daemon of another root",
  async () => {
    const unit = await unmarkedScope();
    const onDefault = await daemonOn(await placeOf("default"), 1);
    expect(await refused(onDefault, "default-0")).toContain(unit);
    const onAnother = await daemonOn(await placeOf("private"), 1);
    await admitted(onAnother, "beside-0");
    expect(await refused(onAnother, "beside-1")).not.toContain(unit);
  },
  TEST_MS,
);
