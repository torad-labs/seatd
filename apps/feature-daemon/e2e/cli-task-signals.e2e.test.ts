import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
import { awaitValue } from "./_awaits.ts";
import { type CliRun, childEnvironment, jsonOf, seatdAt } from "./_cli.ts";
import { type BootedDaemon, drive, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

import { cleanups, cli, EPISODE, enable, FIELDS, SEAT, wire } from "./_task-signals.ts";

afterEach(cleanups.runAll);

test("JSONL exports only the validated window or its suffix, with zero bytes on timeout or error", async () => {
  const daemon = await cleanups.startDaemon();
  const { token } = unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh", extraArgs: ["secret"] }));
  const { id, first, event } = await enable(daemon, SEAT);
  const read = (...args: string[]): Promise<CliRun> =>
    seatdAt(daemon.home.rootDir, ["task-signals", SEAT, ...args, "--jsonl"]);
  const report = (await cli(daemon, SEAT, "report", id, "correction")).result;
  const all = await read("events", id);
  expect(all).toEqual({
    exitCode: 0,
    stderr: "",
    stdout: `${JSON.stringify(event)}\n${JSON.stringify(report)}\n`,
  });
  expect(await read("events", id, "--json")).toEqual(all);
  for (const excluded of [token, "secret", SEAT, daemon.home.dir]) {
    expect(all.stdout).not.toContain(excluded);
  }
  expect((await read("events", id, first, "--timeout", "1s")).stdout).toBe(`${JSON.stringify(report)}\n`);
  const empty = read("events", id, String(report?.event_id), "--timeout", "100ms");
  expect(await drive(daemon.root, empty)).toEqual({ exitCode: 0, stderr: "", stdout: "" });
  expect(await read("disable")).toMatchObject({ exitCode: 2, stdout: "" });
  expect(await read("events", id, OTHER)).toMatchObject({ exitCode: 4, stdout: "" });
  expect(jsonOf(await read("events", id, OTHER, "--json"))).toMatchObject({ error: "BACKEND_DENIED" });
  for (const args of [["events", id], ["report", id, "correction"], ["disable"]]) {
    const run = await seatdAt(daemon.home.rootDir, ["task-signals", SEAT, ...args, "--extended"]);
    expect(run).toMatchObject({ exitCode: 2, stdout: "" });
    expect(run.stderr).toContain("--extended applies only to task-signals <seat> enable");
  }
});

const OTHER = "5f7bb235-ea49-4dcf-b21d-cacf412e6bb5";
const START = 1_797_000_000_000;
const ENABLE: JsonObject = { seat: SEAT, action: "enable", [FIELDS.episode]: EPISODE, role: "worker" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

test("only the local host can opt in, never a label, caller claim, role, seat or attach token", async () => {
  const daemon = await cleanups.startDaemon({ roles: ["operator"] });
  const spawned = unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh", episodeLabel: EPISODE }));
  const attach = unwrap(await daemon.host.mintAttachToken(SEAT));
  const host = await wire(daemon);
  for (const token of [spawned.token, await daemon.root.readRoleToken("operator"), attach.token]) {
    const request = await wire(daemon, token);
    expect(await request(ENABLE)).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  }
  const report = { seat: SEAT, action: "report", [FIELDS.task]: OTHER, kind: "completion" };
  for (const args of [
    { ...ENABLE, extended: false },
    { ...ENABLE, caller: "host" },
    { ...ENABLE, [FIELDS.episode]: "/private/file" },
    { ...ENABLE, role: "private words" },
    { ...ENABLE, body: { tool: "private words" } },
    { ...report, consent: true, [FIELDS.episode]: EPISODE },
  ]) {
    const refused = await host(args);
    expect(refused).toMatchObject({ ok: false, error: "MALFORMED" });
    expect(JSON.stringify(refused)).not.toContain("private");
  }
  expect(await host(report)).toMatchObject({ ok: false, error: "BACKEND_DENIED" });
  const asSeat = await seatdAt(
    daemon.home.rootDir,
    ["task-signals", SEAT, "enable", EPISODE, "worker", "--json"],
    {
      env: [["SEATD_SEAT_TOKEN", spawned.token]],
    },
  );
  expect(jsonOf(asSeat)).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  const task = await enable(daemon, SEAT);
  const seat = await wire(daemon, spawned.token);
  for (const args of [
    { ...report, [FIELDS.task]: task.id },
    { seat: SEAT, action: "events", [FIELDS.task]: task.id },
    { seat: SEAT, action: "disable" },
  ]) {
    expect(await seat(args)).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  }
});

async function rejectUnstructured(
  host: (args: JsonObject) => Promise<JsonObject>,
  id: string,
): Promise<JsonObject> {
  const report = { seat: SEAT, action: "report", [FIELDS.task]: id, kind: "correction" };
  for (const extra of [
    { text: "private-note" },
    { kind: "seat_exited" },
    { kind: "private-note" },
    { kind: "verifier" },
    { result: "pass" },
    { [FIELDS.event]: OTHER },
    { [FIELDS.timestamp]: 10 },
  ]) {
    const denied = await host({ ...report, ...extra });
    expect(denied).toMatchObject({ ok: false, error: "MALFORMED" });
    expect(JSON.stringify(denied)).not.toContain("private");
  }
  return report;
}

async function reportOutcomes(
  daemon: BootedDaemon,
  task: Awaited<ReturnType<typeof enable>>,
): Promise<Record<string, unknown>[]> {
  const { event, id, first } = task;
  const attribution = { source: "seatd", [FIELDS.episode]: EPISODE, [FIELDS.task]: id, role: "worker" };
  const observed = [event];
  const identities = new Set([first]);
  for (const [kind, result] of [
    ["intervention"],
    ["correction"],
    ["verifier", "fail"],
    ["verifier", "pass"],
    ["completion"],
  ] as const) {
    const values: string[] = [];
    const detail: Record<string, string> = {};
    if (result !== undefined) {
      values.push(result);
      detail.result = result;
    }
    const reply = await cli(daemon, SEAT, "report", id, kind, ...values);
    expect(reply.result).toEqual({
      ...attribution,
      [FIELDS.event]: expect.stringMatching(UUID),
      [FIELDS.timestamp]: daemon.root.clock.now(),
      kind,
      provenance: "reported",
      ...detail,
    });
    if (typeof reply.result?.event_id !== "string") {
      throw new Error("missing reported event");
    }
    identities.add(reply.result.event_id);
    observed.push(reply.result);
  }
  expect(identities.size).toBe(observed.length);
  return observed;
}

test("off/on/off: facts and explicit reports stay local, typed, attributable and disposable", async () => {
  const logs: unknown[] = [];
  const log = (...entry: unknown[]): void => {
    logs.push(entry);
  };
  const daemon = await cleanups.startDaemon({
    clockStartMs: START,
    logger: { info: log, warn: log, error: log },
  });
  const host = await wire(daemon);
  expect(await host(ENABLE)).toMatchObject({ ok: false, error: "UNKNOWN_SEAT" });
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh", extraArgs: ["private-argv"] }));
  unwrap(await daemon.host.write({ seat: SEAT, bytes: "private-terminal" }));
  expect(await cli(daemon, SEAT, "report", OTHER, "completion")).toMatchObject({ ok: false });
  const { event, id, first } = await enable(daemon, SEAT);
  const attribution = { source: "seatd", [FIELDS.episode]: EPISODE, [FIELDS.task]: id, role: "worker" };
  expect(event).toEqual({
    ...attribution,
    [FIELDS.event]: first,
    [FIELDS.timestamp]: daemon.root.clock.now(),
    kind: "seat_live",
    provenance: "observed",
  });
  expect(first).toMatch(UUID);
  expect(id).toMatch(UUID);
  expect(first).not.toBe(id);
  expect(await host(ENABLE)).toMatchObject({ ok: false });
  const report = await rejectUnstructured(host, id);
  const observed = await reportOutcomes(daemon, { event, id, first });
  expect((await cli(daemon, SEAT, "events", id)).result).toEqual({ events: observed });
  expect((await cli(daemon, SEAT, "events", id, first)).result).toEqual({ events: observed.slice(1) });
  expect(JSON.stringify(unwrap(await daemon.host.list()))).not.toContain(EPISODE);
  expect(await cli(daemon, SEAT, "disable")).toMatchObject({ ok: true, result: { enabled: false } });
  expect(await host(report)).toMatchObject({ ok: false });
  expect(await cli(daemon, SEAT, "events", id)).toMatchObject({ ok: false });
  const again = await enable(daemon, SEAT);
  expect(again.id).not.toBe(id);
  expect(await host(report)).toMatchObject({ ok: false });
  expect((await cli(daemon, SEAT, "events", again.id)).result).toEqual({ events: [again.event] });
  expect(JSON.stringify(logs)).not.toContain(EPISODE);
  expect(JSON.stringify(logs)).not.toContain(id);
  expect(JSON.stringify(logs)).not.toContain("private-note");
});

test("delegation requires separate consent in the same episode and never crosses seats or runs", async () => {
  const daemon = await cleanups.startDaemon();
  const host = await wire(daemon);
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const parent = await enable(daemon, SEAT);
  unwrap(await daemon.host.spawn({ seat: "child", provider: "sh" }));
  expect(await cli(daemon, "child", "report", parent.id, "completion")).toMatchObject({ ok: false });
  const child = { ...ENABLE, seat: "child", [FIELDS.parent]: parent.id };
  expect(await host({ ...child, [FIELDS.episode]: OTHER })).toMatchObject({ ok: false });
  expect(await host({ ...child, [FIELDS.parent]: OTHER })).toMatchObject({ ok: false });
  const task = await enable(daemon, "child", parent.id);
  expect(task.event).toMatchObject({ [FIELDS.parent]: parent.id });
  expect(task.id).not.toBe(parent.id);
  expect(await cli(daemon, SEAT, "report", task.id, "completion")).toMatchObject({ ok: false });
  const waiting = host({ seat: "child", action: "events", [FIELDS.task]: task.id, after: task.first });
  expect(await cli(daemon, "child", "disable")).toMatchObject({ ok: true });
  expect(await waiting).toMatchObject({ ok: false });
  const exiting = host({ seat: SEAT, action: "events", [FIELDS.task]: parent.id, after: parent.first });
  unwrap(await daemon.host.alive(SEAT));
  unwrap(await drive(daemon.root, daemon.host.kill(SEAT)));
  expect(await exiting).toMatchObject({
    ok: true,
    result: { events: [{ kind: "seat_exited", provenance: "observed", [FIELDS.task]: parent.id }] },
  });
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  expect(await cli(daemon, SEAT, "report", parent.id, "completion")).toMatchObject({ ok: false });
  expect(await cli(daemon, SEAT, "events", parent.id)).toMatchObject({ ok: false });
  expect(await host(child)).toMatchObject({ ok: false });
});

test("a slow reader gets a cursor error rather than a silently incomplete history", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const task = await enable(daemon, SEAT);
  const send = await wire(daemon);
  const windowSize = 64;
  const report = { seat: SEAT, action: "report", [FIELDS.task]: task.id, kind: "correction" };
  for (let i = 0; i < windowSize; i += 1) {
    expect(await send(report)).toMatchObject({ ok: true });
  }
  const window = await cli(daemon, SEAT, "events", task.id);
  expect(window.result?.events).toHaveLength(windowSize);
  expect(await cli(daemon, SEAT, "events", task.id, task.first)).toMatchObject({
    ok: false,
    error: "BACKEND_DENIED",
  });
});

test("adoption keeps a held terminal, not its task or signal history in SQLite", async () => {
  const rig = memoryHolderRig(cleanups);
  const home = await rig.freshHome();
  const holder = memoryHolder();
  const first = await rig.bootOver(home, holder);
  unwrap(
    await first.host.call("spawn", {
      args: { seat: SEAT, provider: "sh", detached: true },
      read: readSpawnResult,
    }),
  );
  const task = await enable(first, SEAT);
  expect(await cli(first, SEAT, "report", task.id, "completion")).toMatchObject({ ok: true });
  expect(await first.stop()).toBe(0);
  const stored = await Bun.file(first.root.config.databasePath).text();
  expect(stored.includes(EPISODE)).toBe(false);
  expect(stored.includes(task.id)).toBe(false);
  const second = await rig.bootOver(home, holder);
  expect(unwrap(await second.host.alive(SEAT)).isAlive).toBe(true);
  expect(await cli(second, SEAT, "events", task.id)).toMatchObject({ ok: false });
  expect(await cli(second, SEAT, "report", task.id, "completion")).toMatchObject({ ok: false });
});

test("a pipe seat contributes no text and a waiting reader sees precisely the reported event", async () => {
  const daemon = await cleanups.startDaemon();
  const entry = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
  const child = Bun.spawn([process.execPath, entry, "--name", SEAT, "--", "/bin/cat"], {
    env: childEnvironment({}, daemon.home.rootDir),
    cwd: daemon.home.dir,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    await awaitValue(
      daemon,
      async () => {
        const { seats } = unwrap(await daemon.host.list());
        return seats.find((row) => row.seat === SEAT && row.isPipe && row.pid !== undefined);
      },
      { what: "the pipe seat's run" },
    );
    child.stdin.write("private-pipe-text\n");
    const task = await enable(daemon, SEAT);
    const send = await wire(daemon);
    const next = send({ seat: SEAT, action: "events", [FIELDS.task]: task.id, after: task.first });
    const report = await cli(daemon, SEAT, "report", task.id, "verifier", "pass");
    expect(report).toMatchObject({ ok: true });
    const received: unknown = await next;
    expect(received).toEqual({ ok: true, result: { events: [report.result] } });
    expect(JSON.stringify(await cli(daemon, SEAT, "events", task.id))).not.toContain("private-pipe-text");
  } finally {
    await child.stdin.end();
    await child.exited;
  }
  expect(await new Response(child.stdout).text()).toBe("private-pipe-text\n");
  expect(await new Response(child.stderr).text()).toBe("");
});
