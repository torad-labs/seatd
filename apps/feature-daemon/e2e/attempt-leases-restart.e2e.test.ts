import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { ATTEMPT_KEYS as K } from "@seatd/protocol/attempt-evidence";
import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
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
import { drive, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

const { freshHome, bootOver } = memoryHolderRig(cleanups);
const INSPECT = { action: "inspect", environmentId: ENVIRONMENT } as const;
const PERMISSIONS = 0o1000;
const OWNER_ONLY = 0o600;
afterEach(cleanups.runAll);

test("a crash keeps the adopted PTY and durable fence but not consent, records or reset receipts", async () => {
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
  expect(await call(second, EVENTS)).toMatchObject({ status: "lost", events: [] });
  expect(await refused(second, CLOSE)).toBe("BACKEND_DENIED");
  const reserve = { ...RESERVE, episodeId: OTHER };
  expect(await refused(second, reserve)).toBe("BACKEND_DENIED");
  expect(await refused(second, { ...owner, action: "reset", fence: owner.fence + 1 })).toBe("BACKEND_DENIED");
  await call(second, { ...owner, action: "reset" });
  expect(await call(second, { action: "events" })).toMatchObject({ events: [] });
  expect((await call(second, INSPECT)).environments).toEqual([
    { environmentId: ENVIRONMENT, state: "available", fence: 1 },
  ]);
  const bytes = await file.text();
  for (const id of [owner.leaseId, owner.generation, EPISODE, RESERVE.runId]) {
    expect(bytes).not.toContain(id);
  }
  expect(binding(await call(second, reserve)).fence).toBe(2);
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
