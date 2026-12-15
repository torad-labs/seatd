import { createSeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { ATTEMPT_LEASE_MAX_RENEWALS, ATTEMPT_KEYS as K } from "@seatd/protocol/attempt-evidence";
import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
import { readSeatRenameResult } from "@seatd/protocol/verb-seat-rename";
import { createSimBackend } from "#adapters/sim-backend/sim-backend.adapter.ts";
import type { ProcessSpec, SeatLauncher } from "#features/seats/seat-launcher.port.ts";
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
  RUN,
  refused,
  SEAT,
  start,
  wire,
} from "./_attempt-leases.ts";
import { drive, refusalOf, scriptOf, unwrap } from "./_harness.ts";

afterEach(cleanups.runAll);

const TOKEN_HEX_LENGTH = 64;
const MAX_FRAME_BYTES = 262_144;
const DENIED = "BACKEND_DENIED";
const INSPECT = { action: "inspect", environmentId: ENVIRONMENT } as const;

test("invalid requests reveal no schema to roles, seats or attach holders; unknown and revoked tokens fail at hello", async () => {
  const daemon = await cleanups.startDaemon({ roles: ["operator"], storage: "sqlite-file" });
  const seat = unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const attach = unwrap(await daemon.host.mintAttachToken(SEAT));
  for (const token of [seat.token, await daemon.root.readRoleToken("operator"), attach.token]) {
    const send = await wire(daemon, token);
    for (const action of [
      "reserve",
      "renew",
      "release",
      "revoke",
      "reset",
      "withdraw",
      "close",
      "inspect",
      "events",
    ]) {
      expect(await send({ action, unknown: true })).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
    }
  }
  expect(await refused(daemon, { ...RESERVE, generation: "seat_1" })).toBe("MALFORMED");
  expect(await Bun.file(`${daemon.home.rootDir}/attempt-leases.sqlite`).exists()).toBe(false);
  unwrap(await drive(daemon.root, daemon.host.kill(SEAT)));
  for (const token of [seat.token, attach.token, "0".repeat(TOKEN_HEX_LENGTH)]) {
    expect(
      refusalOf(await createSeatdClient({ socketPath: daemon.root.config.socketPath, token })).error,
    ).toBe("PRINCIPAL_DENIED");
  }
});

test("concurrent claimants have one winner; the same generation may own other independent environments", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const left = await wire(daemon);
  const right = await wire(daemon);
  const replies = await Promise.all([left(RESERVE), right({ ...RESERVE, episodeId: OTHER })]);
  expect(replies.filter((reply) => reply.ok === true)).toHaveLength(1);
  expect(replies.filter((reply) => reply.error === DENIED)).toHaveLength(1);
  let episodeId: string = OTHER;
  if (replies[0]?.ok === true) {
    episodeId = EPISODE;
  }
  expect(await refused(daemon, { ...RESERVE, episodeId, environmentId: RUN })).toBe(DENIED);
  expect(await refused(daemon, { ...RESERVE, episodeId, runId: OTHER })).toBe(DENIED);
  const original = binding(await call(daemon, { ...RESERVE, episodeId }));
  const second = binding(await call(daemon, { ...RESERVE, episodeId: RUN, environmentId: OTHER }));
  expect(second.generation).toBe(original.generation);
  expect(second.leaseId).not.toBe(original.leaseId);
  unwrap(await drive(daemon.root, daemon.host.kill(SEAT)));
  expect(await call(daemon, { action: "inspect" })).toMatchObject({
    environments: [{ endReason: "interrupted" }, { endReason: "interrupted" }],
  });
});

test("reserve and renewal replay preserve their original expiry, and exact expiry ends authority, not coverage", async () => {
  const daemon = await cleanups.startDaemon();
  const owner = await start(daemon);
  const expiresAtMs = daemon.root.clock.now() + RESERVE.ttlMs;
  daemon.root.clock.advance(RESERVE.ttlMs - 1);
  expect(await call(daemon, RESERVE)).toMatchObject({
    idempotentReplay: true,
    lease: { ...owner, expiresAtMs },
  });
  const renew = { ...owner, action: "renew", ttlMs: 10, requestId: OTHER };
  const renewed = await call(daemon, renew);
  daemon.root.clock.advance(1);
  expect(await call(daemon, renew)).toEqual({ ...renewed, idempotentReplay: true });
  daemon.root.clock.advance(renew.ttlMs - 1);
  expect(await refused(daemon, renew)).toBe(DENIED);
  expect(await refused(daemon, { ...owner, action: "release" })).toBe(DENIED);
  await call(daemon, CLOSE);
  expect(await call(daemon, EVENTS)).toMatchObject({
    events: [
      { seq: 1, kind: "reserved" },
      { seq: 2, kind: "renewed" },
      { seq: 3, kind: "ended", [K.reason]: "expired", [K.ready]: false },
      { seq: 4, kind: "terminal", coverage: "complete" },
    ],
  });
  expect(await call(daemon, INSPECT)).toMatchObject({
    environments: [{ state: "quarantined", endReason: "expired" }],
  });
  expect(await refused(daemon, { ...RESERVE, episodeId: OTHER })).toBe(DENIED);
  await call(daemon, { ...owner, action: "reset" });
  expect(binding(await call(daemon, { ...RESERVE, episodeId: OTHER })).fence).toBe(2);
  expect(await refused(daemon, { ...owner, action: "reset" })).toBe(DENIED);
});

test("the deadline wakes a reader without another request or seat change", async () => {
  const daemon = await cleanups.startDaemon();
  await start(daemon);
  const send = await wire(daemon);
  const pending = send({ ...EVENTS, afterSeq: 1, timeoutMs: RESERVE.ttlMs * 2 });
  unwrap(await daemon.host.alive(SEAT));
  daemon.root.clock.advance(RESERVE.ttlMs);
  expect(await pending).toMatchObject({
    result: { events: [{ seq: 2, kind: "ended", [K.reason]: "expired" }] },
  });
});

test("natural exit ends observation of the live generation but leaves a complete lifecycle", async () => {
  const daemon = await cleanups.startDaemon({
    scriptFor: () => ({ turns: [{ output: new Uint8Array(0), exitCode: 0 }] }),
  });
  const owner = await start(daemon);
  const send = await wire(daemon);
  const pending = send({ ...EVENTS, afterSeq: 1, timeoutMs: RESERVE.ttlMs });
  unwrap(await daemon.host.write({ seat: SEAT, bytes: "exit\n" }));
  expect(await drive(daemon.root, pending)).toMatchObject({
    result: { events: [{ kind: "ended", [K.reason]: "interrupted" }] },
  });
  await call(daemon, { ...owner, action: "reset" });
  expect(await call(daemon, EVENTS)).toMatchObject({
    events: [
      { kind: "reserved" },
      { kind: "ended" },
      { kind: "reset" },
      { kind: "terminal", coverage: "complete" },
    ],
  });
});

test("close before or after reset is final; retries never append a record or grant authority", async () => {
  const daemon = await cleanups.startDaemon();
  const owner = await start(daemon);
  const reset = { action: "reset", ...owner };
  expect(await refused(daemon, CLOSE)).toBe(DENIED);
  expect(await refused(daemon, reset)).toBe(DENIED);
  for (const request of [{ action: "release", ...owner }, CLOSE]) {
    expect(await call(daemon, request)).toMatchObject({ idempotentReplay: false });
    expect(await call(daemon, request)).toMatchObject({ idempotentReplay: true });
  }
  const sealed = await call(daemon, EVENTS);
  expect(sealed).toMatchObject({
    status: "closed",
    events: [{ kind: "reserved" }, { kind: "ended" }, { kind: "terminal", coverage: "complete" }],
  });
  expect(await call(daemon, INSPECT)).toMatchObject({ environments: [{ state: "quarantined" }] });
  await call(daemon, reset);
  expect(await call(daemon, reset)).toMatchObject({ idempotentReplay: true });
  expect(await call(daemon, EVENTS)).toEqual(sealed);
  expect(await refused(daemon, RESERVE)).toBe(DENIED);
  const next = binding(await call(daemon, { ...RESERVE, episodeId: OTHER }));
  await call(daemon, { action: "revoke", ...next });
  expect(await call(daemon, { action: "revoke", ...next })).toMatchObject({ idempotentReplay: true });
  expect(await refused(daemon, { action: "release", ...next })).toBe(DENIED);
  await call(daemon, { action: "reset", ...next });
  expect(await call(daemon, { ...CLOSE, episodeId: OTHER })).toMatchObject({ idempotentReplay: true });
  expect(await call(daemon, { ...EVENTS, episodeId: OTHER })).toMatchObject({
    events: [
      { kind: "reserved" },
      { kind: "ended", [K.reason]: "revoked" },
      { kind: "reset" },
      { kind: "terminal", coverage: "complete" },
    ],
  });
});

test("withdraw wakes a reader without any queued evidence, terminal or reset receipt", async () => {
  const daemon = await cleanups.startDaemon();
  const owner = await start(daemon);
  const read = await wire(daemon);
  const waiting = read({ ...EVENTS, afterSeq: 1, timeoutMs: 1000 });
  unwrap(await daemon.host.alive(SEAT));
  const withdraw = { action: "withdraw", episodeId: EPISODE };
  await call(daemon, withdraw);
  expect(await waiting).toMatchObject({ result: { status: "revoked", events: [] } });
  expect(await call(daemon, withdraw)).toMatchObject({ idempotentReplay: true });
  expect(await call(daemon, INSPECT)).toMatchObject({
    environments: [{ state: "quarantined", endReason: "revoked" }],
  });
  await call(daemon, { action: "reset", ...owner });
  expect(await refused(daemon, { action: "reset", ...owner })).toBe(DENIED);
  expect(await refused(daemon, CLOSE)).toBe(DENIED);
  expect(await call(daemon, EVENTS)).toMatchObject({ status: "revoked", events: [] });
  expect(await call(daemon, { action: "events" })).toMatchObject({ events: [] });
});

test("event loss sticks through terminal, including eviction to make room for terminal itself", async () => {
  const daemon = await cleanups.startDaemon({ attemptLimits: { maxEvents: 2, maxEnvironments: 1 } });
  const owner = await start(daemon);
  expect(await refused(daemon, { ...RESERVE, episodeId: OTHER, environmentId: OTHER })).toBe(DENIED);
  await call(daemon, { ...owner, action: "release" });
  await call(daemon, CLOSE);
  expect(await call(daemon, EVENTS)).toMatchObject({
    status: "lost",
    nextSeq: 3,
    events: [
      { seq: 2, kind: "ended" },
      { seq: 3, kind: "terminal", coverage: "lost", [K.leases]: 1, [K.ends]: 1 },
    ],
  });
  expect(await call(daemon, { action: "events", cursor: 0, limit: 1 })).toMatchObject({
    status: "lost",
    hasMore: true,
    nextCursor: 2,
  });
  await call(daemon, { ...owner, action: "reset" });
  expect(await refused(daemon, { ...RESERVE, episodeId: OTHER, environmentId: OTHER })).toBe(DENIED);
});

test("live rename preserves identity but replacement at the same PID and time cannot reuse the old grant", async () => {
  const daemon = await cleanups.startDaemon({
    launcher: (): SeatLauncher => ({
      spawn: (spec: ProcessSpec): ReturnType<SeatLauncher["spawn"]> =>
        createSimBackend({ scriptFor: scriptOf([]), firstPid: 910_000 }).spawn(spec),
    }),
  });
  const original = unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const owner = binding(await call(daemon, RESERVE));
  const startedAt = daemon.root.clock.now();
  expect(binding(await call(daemon, { ...RESERVE, seat: owner.generation }))).toEqual(owner);
  unwrap(
    await daemon.host.call("seatRename", { args: { seat: SEAT, to: "new" }, read: readSeatRenameResult }),
  );
  expect(binding(await call(daemon, { ...RESERVE, seat: "new" }))).toEqual(owner);
  unwrap(
    await daemon.host.call("seatRename", { args: { seat: "new", to: SEAT }, read: readSeatRenameResult }),
  );
  const replacement = unwrap(
    await daemon.host.call("respawn", { args: { seat: SEAT }, read: readSpawnResult }),
  );
  expect(replacement.pid).toBe(original.pid);
  expect(daemon.root.clock.now()).toBe(startedAt);
  expect(await call(daemon, INSPECT)).toMatchObject({ environments: [{ endReason: "replaced" }] });
  const reset = { ...owner, action: "reset" };
  expect(await refused(daemon, { ...reset, generation: "seat_999" })).toBe(DENIED);
  expect(await refused(daemon, { ...reset, fence: owner.fence + 1 })).toBe(DENIED);
  await call(daemon, reset);
  const successor = binding(await call(daemon, { ...RESERVE, episodeId: OTHER }));
  expect(successor.generation).not.toBe(owner.generation);
  expect(await refused(daemon, { ...owner, action: "renew", ttlMs: 1 })).toBe(DENIED);
  expect(await refused(daemon, { ...owner, action: "release" })).toBe(DENIED);
  expect(await refused(daemon, reset)).toBe(DENIED);
  expect(await call(daemon, INSPECT)).toMatchObject({ environments: [{ ...successor, state: "leased" }] });
});

test("renewals without request IDs stop at the bound and pages fit the frame", async () => {
  const daemon = await cleanups.startDaemon({ storage: "memory" });
  const owner = await start(daemon);
  const renew = { ...owner, action: "renew", ttlMs: RESERVE.ttlMs };
  for (let count = 0; count < ATTEMPT_LEASE_MAX_RENEWALS; count += 1) {
    await call(daemon, renew);
  }
  expect(await refused(daemon, renew)).toBe(DENIED);
  const page = await call(daemon, EVENTS);
  expect(page).toMatchObject({ hasMore: true, nextCursor: 256, nextSeq: 256 });
  expect(JSON.stringify(page).length).toBeLessThan(MAX_FRAME_BYTES);
  expect(await call(daemon, { ...EVENTS, afterSeq: ATTEMPT_LEASE_MAX_RENEWALS })).toMatchObject({
    hasMore: false,
    events: [{ seq: ATTEMPT_LEASE_MAX_RENEWALS + 1 }],
  });
});
