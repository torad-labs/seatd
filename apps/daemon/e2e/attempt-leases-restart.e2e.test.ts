import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { ATTEMPT_KEYS as K } from "@seatd/protocol/attempt-evidence";
import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
import { probeAttemptStorage } from "#adapters/sqlite/_schema-probe.ts";
import {
  binding,
  CLOSE,
  call,
  cleanups,
  ENVIRONMENT,
  EPISODE,
  EVENTS,
  OTHER,
  RESERVE,
  refused,
  SEAT,
  start,
  wire,
} from "./_attempt-leases.ts";
import { type BootedDaemon, drive, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

const { freshHome, bootOver } = memoryHolderRig(cleanups);
const INSPECT = { action: "inspect", environmentId: ENVIRONMENT } as const;
const SUCCESSOR = { ...RESERVE, episodeId: OTHER } as const;
const PARALLEL = {
  ...RESERVE,
  episodeId: "00000000-0000-4000-8000-000000000005",
  environmentId: "00000000-0000-4000-8000-000000000006",
  runId: "00000000-0000-4000-8000-000000000007",
} as const;
const PERMISSIONS = 0o1000;
const OWNER_ONLY = 0o600;
afterEach(cleanups.runAll);

interface Recovery {
  readonly second: BootedDaemon;
  readonly owner: ReturnType<typeof binding>;
  readonly file: ReturnType<typeof Bun.file>;
}

async function recoverLease(): Promise<Recovery> {
  const home = await freshHome();
  const holder = memoryHolder();
  const first = await bootOver(home, holder);
  const file = Bun.file(`${home.rootDir}/attempt-leases.sqlite`);
  expect(await file.exists()).toBe(false);
  unwrap(
    await first.host.call("spawn", {
      args: { seat: SEAT, provider: "sh", detached: true },
      read: readSpawnResult,
    }),
  );
  const granted = await call(first, RESERVE);
  const owner = binding(granted);
  expect((await file.stat()).mode % PERMISSIONS).toBe(OWNER_ONLY);
  first.root.signals.fail(new Error("simulated crash"));
  expect(await drive(first.root, first.exited)).toBe(1);
  expect(await first.stop()).toBe(1);
  const second = await bootOver(home, holder);
  expect(unwrap(await second.host.alive(SEAT)).isAlive).toBe(true);
  const recovered = await call(second, INSPECT);
  expect(recovered.producerEpoch).not.toBe(granted.producerEpoch);
  expect(recovered).toMatchObject({
    environments: [{ ...owner, state: "quarantined", endReason: "restart" }],
  });
  return { second, owner, file };
}

test("a crash keeps the adopted PTY and fence; a new reset replays without recreating evidence", async () => {
  const { second, owner, file } = await recoverLease();
  expect(await call(second, EVENTS)).toMatchObject({ status: "lost", events: [] });
  expect(await refused(second, CLOSE)).toBe("BACKEND_DENIED");
  expect(await refused(second, SUCCESSOR)).toBe("BACKEND_DENIED");
  expect(await refused(second, { ...owner, action: "reset", fence: owner.fence + 1 })).toBe("BACKEND_DENIED");
  const reset = { ...owner, action: "reset" };
  expect(await call(second, reset)).toMatchObject({ idempotentReplay: false });
  expect(await call(second, reset)).toMatchObject({ idempotentReplay: true });
  expect(await call(second, { action: "events" })).toMatchObject({ events: [] });
  expect((await call(second, INSPECT)).environments).toEqual([
    { environmentId: ENVIRONMENT, state: "available", fence: 1 },
  ]);
  const bytes = await file.text();
  for (const id of [owner.leaseId, owner.generation, EPISODE, RESERVE.runId]) {
    expect(bytes).not.toContain(id);
  }
  await call(second, { action: "withdraw", episodeId: EPISODE });
  expect(await refused(second, reset)).toBe("BACKEND_DENIED");
  expect(binding(await call(second, SUCCESSOR)).fence).toBe(2);
});

function expectDurableReset(second: BootedDaemon, fence: number): void {
  const { tables, rows } = probeAttemptStorage(`${second.home.rootDir}/attempt-leases.sqlite`);
  const cleared = ["lease_id", "run_id", "episode_id", "seat_episode", "expires_at_ms", "end_reason"];
  expect(tables).toEqual(["environments"]);
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual({
    [K.environment]: ENVIRONMENT,
    state: "available",
    fence,
    ...Object.fromEntries(cleared.map((field) => [field, null])),
  });
}

test("withdrawing a recovered episode wakes readers once and leaves a parallel lease intact", async () => {
  const { second, owner } = await recoverLease();
  expect(await refused(second, SUCCESSOR)).toBe("BACKEND_DENIED");
  expect(await call(second, EVENTS)).toMatchObject({ status: "lost", events: [] });
  const parallel = await call(second, PARALLEL);
  const parallelEvents = { action: "events", episodeId: PARALLEL.episodeId };
  const evidence = await call(second, parallelEvents);
  expect(evidence).toMatchObject({ status: "ok", nextCursor: 1, events: [{ seq: 1, kind: "reserved" }] });

  const read = await wire(second);
  const readParallel = await wire(second);
  const events = { action: "events", cursor: 1, timeoutMs: RESERVE.ttlMs };
  const withdraw = { action: "withdraw", episodeId: EPISODE };
  const waiting = readParallel({ ...parallelEvents, afterSeq: 1, timeoutMs: RESERVE.ttlMs });
  const pending = read(events);
  unwrap(await second.host.alive(SEAT));
  expect(await call(second, withdraw)).toMatchObject({ status: "revoked", idempotentReplay: false });
  expect(await drive(second.root, pending)).toMatchObject({ result: { status: "revoked", events: [] } });

  const next = read(events);
  unwrap(await second.host.alive(SEAT));
  expect(await call(second, withdraw)).toMatchObject({ status: "revoked", idempotentReplay: true });
  expect(await call(second, EVENTS)).toMatchObject({ status: "revoked", events: [] });
  expect(await refused(second, SUCCESSOR)).toBe("BACKEND_DENIED");

  const reset = { ...owner, action: "reset" };
  expect(await call(second, reset)).toMatchObject({
    idempotentReplay: false,
    lease: { state: "available", fence: owner.fence },
  });
  expectDurableReset(second, owner.fence);
  expect(await refused(second, reset)).toBe("BACKEND_DENIED");
  expect(await refused(second, CLOSE)).toBe("BACKEND_DENIED");
  expect(await call(second, EVENTS)).toMatchObject({ status: "revoked", events: [] });
  expect(await call(second, { action: "events" })).toEqual(evidence);
  expect(await refused(second, RESERVE)).toBe("BACKEND_DENIED");
  const { episodeId } = SUCCESSOR;
  expect(await call(second, SUCCESSOR)).toMatchObject({
    lease: { state: "leased", environmentId: ENVIRONMENT, episodeId, fence: owner.fence + 1 },
  });
  expect(await drive(second.root, next)).toMatchObject({
    result: { status: "ok", nextCursor: 2, events: [{ kind: "reserved", [K.episode]: episodeId }] },
  });

  expect(await call(second, PARALLEL)).toEqual({ ...parallel, idempotentReplay: true });
  expect(await call(second, parallelEvents)).toEqual(evidence);
  await call(second, { ...binding(parallel), action: "renew", ttlMs: RESERVE.ttlMs });
  expect(await drive(second.root, waiting)).toMatchObject({
    result: { status: "ok", events: [{ seq: 2, kind: "renewed", [K.episode]: PARALLEL.episodeId }] },
  });
});

test("a reset after sealed stream eviction replays without restoring the stream", async () => {
  const daemon = await cleanups.startDaemon({ attemptLimits: { maxStreams: 1 } });
  const owner = await start(daemon);
  await call(daemon, { ...owner, action: "release" });
  await call(daemon, CLOSE);
  await call(daemon, { ...RESERVE, episodeId: OTHER, environmentId: OTHER });
  const reset = { ...owner, action: "reset" };
  expect(await call(daemon, reset)).toMatchObject({ idempotentReplay: false });
  expect(await call(daemon, reset)).toMatchObject({ idempotentReplay: true });
  expect(await call(daemon, EVENTS)).toMatchObject({ status: "lost", events: [] });
});

test("an authorized graceful shutdown seals interrupted evidence before draining the holder", async () => {
  const home = await freshHome();
  const holder = memoryHolder();
  const first = await bootOver(home, holder);
  const owner = await start(first);
  const send = await wire(first);
  const pending = send({ ...EVENTS, afterSeq: 1, timeoutMs: RESERVE.ttlMs });
  unwrap(await first.host.alive(SEAT));
  first.root.signals.raise("SIGTERM");
  expect(await drive(first.root, pending)).toMatchObject({
    result: {
      events: [
        { kind: "ended", [K.reason]: "restart", seq: 2 },
        { kind: "terminal", seq: 3, coverage: "interrupted", [K.leases]: 1, [K.ends]: 1 },
      ],
    },
  });
  expect(await first.stop()).toBe(0);
  const second = await bootOver(home, holder);
  expect(await call(second, INSPECT)).toMatchObject({ environments: [{ ...owner, endReason: "restart" }] });
  expect(await call(second, EVENTS)).toMatchObject({ events: [] });
});

test("a missing open file or corrupt existing file fails closed and never mints another fence", async () => {
  const daemon = await cleanups.startDaemon({ storage: "sqlite-file" });
  await start(daemon);
  const file = Bun.file(`${daemon.home.rootDir}/attempt-leases.sqlite`);
  await file.delete();
  expect(await refused(daemon, INSPECT)).toBe("BACKEND_DENIED");
  expect(await refused(daemon, RESERVE)).toBe("BACKEND_DENIED");
  expect(await file.exists()).toBe(false);
  const other = await cleanups.startDaemon({ storage: "sqlite-file" });
  await Bun.write(`${other.home.rootDir}/attempt-leases.sqlite`, "corrupt");
  expect(await refused(other, INSPECT)).toBe("BACKEND_DENIED");
});
