import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { type FleetTask, readFleetReply } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
import { createCleanups } from "./_cleanups.ts";
import { jsonOf, seatdAt } from "./_cli.ts";
import { type BootedDaemon, connectRaw, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const seat = "builder";
const id = "build";
const task: JsonObject = { id, attempt: 1 };
const assignment: JsonObject = { action: "assign", id, seat, goal: "package", criteria: "ci" };

async function call(daemon: BootedDaemon, args: JsonObject): Promise<JsonObject> {
  return unwrap(await daemon.host.call("fleet", { args, read: readFleetReply }));
}

async function snapshot(daemon: BootedDaemon): Promise<string> {
  const result = await call(daemon, { action: "snapshot" });
  if (typeof result.cursor !== "string") {
    throw new Error("missing fleet cursor");
  }
  return result.cursor;
}

test("only the bound worker reports; reading a report does not verify it", async () => {
  const daemon = await cleanups.startDaemon();
  const worker = unwrap(await daemon.host.spawn({ seat, provider: "sh" }));
  const other = unwrap(await daemon.host.spawn({ seat: "reviewer", provider: "sh" }));
  const run = await seatdAt(daemon.home.rootDir, ["fleet", "assign", id, seat, "package", "ci", "--json"]);
  expect(jsonOf(run)).toMatchObject({ ok: true, result: { task: { state: "assigned", attempt: 1 } } });
  const report = { action: "report", ...task, artifact: "sha-1" };
  const verify = { action: "verify", ...task, verifier: "ci-run-1" };
  const stranger = await connectRaw(daemon.root.config.socketPath, other.token);
  cleanups.add(() => stranger.close());
  stranger.send({ verb: "fleet", args: report });
  expect(await stranger.next()).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  const agent = await connectRaw(daemon.root.config.socketPath, worker.token);
  cleanups.add(() => agent.close());
  const after = await snapshot(daemon);
  agent.send({ verb: "fleet", args: { action: "dispatch", ...task, text: "self" } });
  expect(await agent.next()).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  agent.send({ verb: "fleet", args: report });
  expect(await agent.next()).toMatchObject({ ok: true, result: { task: { state: "reported" } } });
  agent.send({ verb: "fleet", args: { action: "show", ...task } });
  expect(await agent.next()).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  agent.send({ verb: "fleet", args: verify });
  expect(await agent.next()).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  const watched = await call(daemon, { action: "watch", after, timeoutMs: 0 });
  expect(watched).toMatchObject({ isReset: false, tasks: [{ state: "reported", artifact: "sha-1" }] });
  expect(watched.events).toContainEqual(expect.objectContaining({ kind: "report", id }));
  const attention = await seatdAt(daemon.home.rootDir, ["fleet", "attention"]);
  expect(attention.exitCode).toBe(0);
  expect(attention.stdout).toContain("build#1");
  expect(attention.stdout).toContain("sha-1");
  expect(attention.stdout).not.toContain("--repo");
  expect(await call(daemon, verify)).toMatchObject({ task: { state: "verified", verifier: "ci-run-1" } });
  const cleared = await seatdAt(daemon.home.rootDir, ["fleet", "attention"]);
  expect(cleared.exitCode).toBe(0);
  expect(cleared.stdout).not.toContain("build#1");
});

test("a checked result upgrades a manual sign-off and wakes a watching manager", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat, provider: "sh" }));
  await call(daemon, assignment);
  const sha1Length = 40;
  const sha256Length = 64;
  const commit = "a".repeat(sha1Length);
  const digest = "b".repeat(sha256Length);
  const verifier = `git:${commit} exit:0 sha256:${digest}`;
  const verify = { action: "verify", ...task, verifier };
  await call(daemon, { action: "report", ...task, artifact: commit });
  await call(daemon, verify);
  const after = await snapshot(daemon);
  const check = { commit, digest, program: "c".repeat(sha256Length) };
  await call(daemon, { ...verify, check });
  const next = await call(daemon, { action: "watch", after, timeoutMs: 0 });
  expect(next.events).toContainEqual(expect.objectContaining({ kind: "verify", id }));
  expect(next.tasks).toMatchObject([{ check, verifier }]);
  const list = await seatdAt(daemon.home.rootDir, ["fleet", "list"]);
  expect(list.stdout).toContain("1 checked  0 attested");
  await call(daemon, { ...verify, check });
  expect(next.cursor).toBe(await snapshot(daemon));
});

test("a held process keeps its assignment after restart but an old watch must resync", async () => {
  const rig = memoryHolderRig(cleanups);
  const home = await rig.freshHome();
  const holder = memoryHolder();
  const first = await rig.bootOver(home, holder);
  unwrap(
    await first.host.call("spawn", { args: { seat, provider: "sh", detached: true }, read: readSpawnResult }),
  );
  await call(first, assignment);
  await call(first, { action: "block", ...task, reason: "review" });
  const after = await snapshot(first);
  expect(await first.stop()).toBe(0);
  const second = await rig.bootOver(home, holder);
  const state = await call(second, { action: "watch", after, timeoutMs: 0 });
  expect(state).toMatchObject({
    isReset: true,
    events: [],
    tasks: [{ id, state: "blocked", reason: "review" }],
  });
  expect(await call(second, { action: "work", ...task })).toMatchObject({
    task: { state: "working", attempt: 1 },
  });
});

test("a reused name cannot report against a lost assignment", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat, provider: "sh" }));
  await call(daemon, assignment);
  unwrap(await daemon.host.stop(seat));
  const next = unwrap(await daemon.host.spawn({ seat, provider: "sh" }));
  const agent = await connectRaw(daemon.root.config.socketPath, next.token);
  cleanups.add(() => agent.close());
  agent.send({ verb: "fleet", args: { action: "report", ...task, artifact: "late" } });
  expect(await agent.next()).toMatchObject({ ok: false });
  expect(await call(daemon, { action: "retry", ...task, seat })).toMatchObject({
    task: { attempt: 2, state: "assigned" },
  });
});

test("renaming wakes a role watching the fleet without changing ownership", async () => {
  const daemon = await cleanups.startDaemon({ roles: ["supervisor"] });
  unwrap(await daemon.host.spawn({ seat, provider: "sh" }));
  await call(daemon, assignment);
  const after = await snapshot(daemon);
  const supervisor = await connectRaw(
    daemon.root.config.socketPath,
    await daemon.root.readRoleToken("supervisor"),
  );
  cleanups.add(() => supervisor.close());
  supervisor.send({ verb: "fleet", args: { action: "watch", after, timeoutMs: 1000 } });
  expect(jsonOf(await seatdAt(daemon.home.rootDir, ["rename", seat, "renamed", "--json"]))).toMatchObject({
    ok: true,
  });
  const reply = await supervisor.next();
  expect(reply).toMatchObject({
    ok: true,
    result: { tasks: [{ id, seat: "renamed" }], seats: [{ seat: "renamed" }] },
  });
  const changes = await call(daemon, { action: "watch", after, timeoutMs: 0 });
  expect(changes.events).toContainEqual(expect.objectContaining({ kind: "renamed" }));
});

test("a live claim cannot be taken over or reused to bypass a dependency", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat, provider: "sh" }));
  unwrap(await daemon.host.spawn({ seat: "tester", provider: "sh" }));
  const dependent: JsonObject = { ...assignment, id: "check", seat: "tester", dependsOn: [id] };
  await call(daemon, assignment);
  const request = async (args: JsonObject): Promise<boolean> =>
    (await daemon.host.call("fleet", { args, read: readFleetReply })).ok;
  expect(await request({ action: "retry", ...task, seat: "tester" })).toBe(false);
  expect(await call(daemon, dependent)).toMatchObject({ task: { state: "pending", pendingOn: [id] } });
  const next = { id: "check", attempt: 1 };
  expect(await request({ action: "work", ...next })).toBe(false);
  expect(await request({ action: "dispatch", ...next, text: "too early" })).toBe(false);
  await call(daemon, { action: "cancel", ...task });
  await call(daemon, { action: "retry", ...task, seat });
  expect(await request({ action: "report", ...task, artifact: "obsolete" })).toBe(false);
  await call(daemon, { action: "report", id, attempt: 2, artifact: "commit" });
  expect(await request({ action: "work", ...next })).toBe(false);
  await call(daemon, { action: "verify", id, attempt: 2, verifier: "ci-run" });
  await call(daemon, { action: "archive", id, attempt: 2 });
  expect(await call(daemon, { action: "show", ...task })).toMatchObject({
    task: { state: "cancelled", attempt: 1 },
  });
  const archived = await seatdAt(daemon.home.rootDir, ["fleet", "show", id, "2", "--json"]);
  expect(jsonOf(archived)).toMatchObject({
    ok: true,
    result: { task: { state: "verified", artifact: "commit", verifier: "ci-run" } },
  });
  expect(await call(daemon, { action: "show", ...next })).toMatchObject({ task: { state: "assigned" } });
  expect(await request({ action: "work", ...next })).toBe(true);
  expect(await request(assignment)).toBe(false);
});

test("only managed dispatch can claim a receipt, even after a lost reply and worker exit", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat, provider: "sh" }));
  await call(daemon, assignment);
  const address = String(unwrap(await daemon.host.list()).seats[0]?.id);
  const ordinary = unwrap(
    await daemon.host.sendMessage({
      seat: address,
      text: "[fleet build#1] package",
      idempotencyKey: "fleet:build:1",
    }),
  );
  const send = { action: "dispatch", ...task, text: "package" };
  const show = { action: "show", ...task };
  expect((await call(daemon, show)).task).not.toHaveProperty("messageId");
  const delivered: { readonly task: FleetTask } | { readonly cursor: string } = unwrap(
    await daemon.host.call("fleet", { args: send, read: readFleetReply }),
  );
  if (!("task" in delivered) || typeof delivered.task.messageId !== "string") {
    throw new Error("missing dispatch receipt");
  }
  const { messageId } = delivered.task;
  expect(messageId).not.toBe(ordinary.messageId);
  expect(unwrap(await daemon.host.deliveryStatus(messageId)).text).toBe("host: [fleet build#1] package");
  await call(daemon, { action: "block", ...task, reason: "input" });
  unwrap(await daemon.host.stop(seat));
  expect(await call(daemon, send)).toMatchObject({ task: { messageId, state: "blocked" } });
  expect(
    await daemon.host.call("fleet", { args: { ...send, text: "different" }, read: readFleetReply }),
  ).toMatchObject({ ok: false });
});

test("a manager's earlier view cannot authorize dispatch after cancellation or retry", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat, provider: "sh" }));
  await call(daemon, assignment);
  const stale = { action: "dispatch", ...task, text: "obsolete" };
  await call(daemon, { action: "cancel", ...task });
  expect(await daemon.host.call("fleet", { args: stale, read: readFleetReply })).toMatchObject({ ok: false });
  await call(daemon, { action: "retry", ...task, seat });
  expect(await daemon.host.call("fleet", { args: stale, read: readFleetReply })).toMatchObject({ ok: false });
  expect((await call(daemon, { action: "show", ...task })).task).not.toHaveProperty("messageId");
  expect((await call(daemon, { ...stale, attempt: 2 })).task).toHaveProperty("messageId");
});
