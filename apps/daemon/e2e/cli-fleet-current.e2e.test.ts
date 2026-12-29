import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { createCleanups } from "./_cleanups.ts";
import { type JsonReply, jsonOf, seatdAt } from "./_cli.ts";
import { callFleet } from "./_fleet-verb.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import { connectRaw } from "./_raw-connection.ts";
import { verbWire } from "./_verb-wire.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const CONTRACT_KEYS = [
  "id",
  "seatId",
  "attempt",
  "revision",
  "updatedAt",
  "goal",
  "criteria",
  "state",
  "pendingCount",
  "failedCount",
  "budgetExhausted",
];
const SEAT_ID = /^seat_[1-9][0-9]*$/u;
const NO_WORK = "no active fleet assignment for this seat";
const REFUSED_WAIT_MS = 500;
const READS = 3;

function assign(daemon: BootedDaemon, fields: JsonObject): Promise<JsonObject> {
  return callFleet(daemon.host, {
    action: "assign",
    goal: "parser changes",
    criteria: "parser tests",
    ...fields,
  });
}

/** `seatd fleet current --json` run as the seat that holds the token, in its own process. */
async function viaCli(daemon: BootedDaemon, token: string): Promise<JsonReply> {
  const run = await seatdAt(daemon.home.rootDir, ["fleet", "current", "--json"], {
    env: [["SEATD_SEAT_TOKEN", token]],
  });
  expect(run.stderr).toBe("");
  return jsonOf(run);
}

function wire(daemon: BootedDaemon, token: string): Promise<(args?: JsonObject) => Promise<JsonObject>> {
  return verbWire(cleanups, { daemon, token, verb: "fleetCurrent" });
}

test("a seat reads its own claim through the real CLI, in exactly the contract's eleven fields", async () => {
  const daemon = await cleanups.startDaemon();
  const worker = unwrap(await daemon.host.spawn({ seat: "builder", provider: "sh" }));
  await assign(daemon, { id: "build", seat: "builder", budgetTokens: 500 });
  const reply = await viaCli(daemon, worker.token);
  expect(reply).toMatchObject({ ok: true, command: "fleet" });
  expect(Object.keys(reply.result ?? {})).toEqual(CONTRACT_KEYS);
  expect(reply.result).toMatchObject({
    id: "build",
    attempt: 1,
    revision: 1,
    failedCount: 0,
    goal: "parser changes",
    criteria: "parser tests",
    state: "assigned",
    pendingCount: 0,
    budgetExhausted: false,
  });
  expect(String(reply.result?.seatId)).toMatch(SEAT_ID);
  expect(typeof reply.result?.updatedAt).toBe("number");
  const text = await seatdAt(daemon.home.rootDir, ["fleet", "current"], {
    env: [["SEATD_SEAT_TOKEN", worker.token]],
  });
  expect(text.exitCode).toBe(0);
  expect(text.stdout).toContain("parser changes");
  expect(text.stdout).toContain("parser tests");
  expect(text.stdout).not.toContain(worker.token);
});

test("the view follows the claim's states and goes dark once the seat is released or the attempt ends", async () => {
  const daemon = await cleanups.startDaemon();
  const worker = unwrap(await daemon.host.spawn({ seat: "builder", provider: "sh" }));
  unwrap(await daemon.host.spawn({ seat: "linter", provider: "sh" }));
  await assign(daemon, { id: "lint", seat: "linter" });
  await assign(daemon, { id: "build", seat: "builder", dependsOn: ["lint"] });
  const seen = async (): Promise<unknown> => (await viaCli(daemon, worker.token)).result;
  expect(await seen()).toMatchObject({ state: "pending", pendingCount: 1 });
  expect(JSON.stringify(await seen())).not.toContain("lint");
  const lint = { id: "lint", attempt: 1 };
  await callFleet(daemon.host, { action: "report", ...lint, artifact: "commit-1" });
  await callFleet(daemon.host, { action: "verify", ...lint, verifier: "ci-1" });
  expect(await seen()).toMatchObject({ state: "assigned", pendingCount: 0 });
  const build = { id: "build", attempt: 1 };
  await callFleet(daemon.host, { action: "work", ...build });
  expect(await seen()).toMatchObject({ state: "working" });
  await callFleet(daemon.host, { action: "block", ...build, reason: "review" });
  const blocked = await seen();
  expect(blocked).toMatchObject({ state: "blocked" });
  expect(JSON.stringify(blocked)).not.toContain("review");
  await callFleet(daemon.host, { action: "work", ...build });
  await callFleet(daemon.host, { action: "report", ...build, artifact: "commit-2" });
  expect(await viaCli(daemon, worker.token)).toMatchObject({ ok: false, error: "BACKEND_DENIED" });
  await callFleet(daemon.host, { action: "fail", ...build, reason: "rejected" });
  expect(await viaCli(daemon, worker.token)).toMatchObject({ ok: false, error: "BACKEND_DENIED" });
  await callFleet(daemon.host, { action: "retry", ...build, seat: "builder" });
  expect(await seen()).toMatchObject({ id: "build", attempt: 2, state: "assigned" });
  await callFleet(daemon.host, { action: "cancel", id: "build", attempt: 2 });
  expect(await viaCli(daemon, worker.token)).toMatchObject({ ok: false, error: "BACKEND_DENIED" });
});

test("a manager never reads it: host, role and attach hear PRINCIPAL_DENIED before any argument is read", async () => {
  const daemon = await cleanups.startDaemon({ roles: ["operator"] });
  unwrap(await daemon.host.spawn({ seat: "builder", provider: "sh" }));
  await assign(daemon, { id: "build", seat: "builder" });
  const attach = unwrap(await daemon.host.mintAttachToken("builder"));
  const tokens = [daemon.hostToken, await daemon.root.readRoleToken("operator")];
  for (const token of tokens) {
    const ask = await wire(daemon, token);
    for (const args of [{ version: 1 }, {}, undefined, { version: 9, seat: "builder" }]) {
      const refused = await ask(args);
      expect(refused).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
      expect(JSON.stringify(refused)).not.toContain("build");
    }
    const asCli = await viaCli(daemon, token);
    expect(asCli).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  }
  const viaAttach = await wire(daemon, attach.token);
  expect(await viaAttach({ version: 1 })).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
});

test("a seat that holds no claim learns nothing of another's, and says the same for every reason", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat: "builder", provider: "sh" }));
  const idle = unwrap(await daemon.host.spawn({ seat: "reviewer", provider: "sh" }));
  const none = await viaCli(daemon, idle.token);
  expect(none).toMatchObject({
    ok: false,
    error: "BACKEND_DENIED",
    reason: expect.stringContaining(NO_WORK),
  });
  await assign(daemon, { id: "build", seat: "builder" });
  const foreign = await viaCli(daemon, idle.token);
  expect(foreign).toEqual(none);
  expect(JSON.stringify(foreign)).not.toContain("build");
  expect(JSON.stringify(foreign)).not.toContain("parser");
});

test("a claim of an earlier run of a reused name is never shown to the next run or to the old token", async () => {
  const daemon = await cleanups.startDaemon();
  const first = unwrap(await daemon.host.spawn({ seat: "builder", provider: "sh" }));
  await assign(daemon, { id: "build", seat: "builder" });
  const earlier = await wire(daemon, first.token);
  expect(await earlier({ version: 1 })).toMatchObject({ ok: true, result: { current: { id: "build" } } });
  unwrap(await daemon.host.stop("builder"));
  const next = unwrap(await daemon.host.spawn({ seat: "builder", provider: "sh" }));
  // The old connection ends with its token. Whatever it hears, never the claim.
  const late = await Promise.race([earlier({ version: 1 }), Bun.sleep(REFUSED_WAIT_MS).then(() => "closed")]);
  expect(JSON.stringify(late)).not.toContain("build");
  await expect(connectRaw(daemon.root.config.socketPath, first.token)).rejects.toThrow();
  const reused = await viaCli(daemon, next.token);
  expect(reused).toMatchObject({ ok: false, error: "BACKEND_DENIED" });
  expect(JSON.stringify(reused)).not.toContain("build");
  await callFleet(daemon.host, { action: "retry", id: "build", attempt: 1, seat: "builder" });
  expect((await viaCli(daemon, next.token)).result).toMatchObject({ id: "build", attempt: 2 });
});

test("a request that names more than its version is malformed, and teaches nothing of the claim", async () => {
  const daemon = await cleanups.startDaemon();
  const worker = unwrap(await daemon.host.spawn({ seat: "builder", provider: "sh" }));
  await assign(daemon, { id: "build", seat: "builder" });
  const ask = await wire(daemon, worker.token);
  const refused = await ask({ version: 1, seat: "reviewer" });
  expect(refused).toMatchObject({ ok: false, error: "MALFORMED" });
  expect(JSON.stringify(refused)).not.toContain("parser");
  expect(await ask({ version: 1 })).toMatchObject({ ok: true, result: { version: 1 } });
});

test("the read changes nothing: no ledger event and no cursor movement", async () => {
  const daemon = await cleanups.startDaemon();
  const worker = unwrap(await daemon.host.spawn({ seat: "builder", provider: "sh" }));
  await assign(daemon, { id: "build", seat: "builder" });
  const before = await callFleet(daemon.host, { action: "snapshot" });
  for (let attempt = 0; attempt < READS; attempt += 1) {
    expect(await viaCli(daemon, worker.token)).toMatchObject({ ok: true });
  }
  const after = await callFleet(daemon.host, { action: "snapshot" });
  expect(after.cursor).toBe(before.cursor);
  expect(after.tasks).toEqual(before.tasks);
  expect(after.events).toEqual([]);
});
