import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { jsonOf, seatdAt } from "./_cli.ts";
import { drive, unwrap } from "./_harness.ts";
import { cleanups, cli, EPISODE, enable, FIELDS, SEAT, wire } from "./_task-signals.ts";

afterEach(cleanups.runAll);

test("the CLI cannot fall through from an attach credential to the host file", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const attach = unwrap(await daemon.host.mintAttachToken(SEAT));
  const run = await seatdAt(
    daemon.home.rootDir,
    ["--json", "task-signals", SEAT, "enable", EPISODE, "worker"],
    {
      env: [["SEATD_ATTACH_TOKEN", attach.token]],
    },
  );
  expect(jsonOf(run)).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
  expect(run.stdout).not.toContain(attach.token);
});

test("a parent's normal exit stays a fact in its child's window, with the child's cursor intact", async () => {
  const daemon = await cleanups.startDaemon();
  const host = await wire(daemon);
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  unwrap(await daemon.host.spawn({ seat: "child", provider: "sh" }));
  const parent = await enable(daemon, SEAT);
  const child = await enable(daemon, "child", parent.id);
  const exiting = host({ seat: SEAT, action: "events", [FIELDS.task]: parent.id, after: parent.first });
  unwrap(await daemon.host.alive(SEAT));
  unwrap(await drive(daemon.root, daemon.host.kill(SEAT)));
  expect(await exiting).toMatchObject({ ok: true, result: { events: [{ kind: "seat_exited" }] } });
  const report = await cli(daemon, "child", "report", child.id, "correction");
  expect(report).toMatchObject({ ok: true });
  expect((await cli(daemon, "child", "events", child.id)).result).toEqual({
    events: [child.event, report.result],
  });
  expect(child.event).toMatchObject({ [FIELDS.parent]: parent.id });
  expect((await cli(daemon, "child", "events", child.id, child.first)).result).toEqual({
    events: [report.result],
  });
});

test("revoking a parent removes only the link: the child keeps its opening event, cursor and consent", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  unwrap(await daemon.host.spawn({ seat: "child", provider: "sh" }));
  const parent = await enable(daemon, SEAT);
  const child = await enable(daemon, "child", parent.id);
  expect(await cli(daemon, SEAT, "disable")).toMatchObject({ ok: true });
  const report = await cli(daemon, "child", "report", child.id, "correction");
  expect(report).toMatchObject({ ok: true });
  const { [FIELDS.parent]: _revoked, ...opening } = child.event;
  const window = await cli(daemon, "child", "events", child.id);
  expect(window.result).toEqual({ events: [opening, report.result] });
  expect(JSON.stringify(window)).not.toContain(parent.id);
  expect((await cli(daemon, "child", "events", child.id, child.first)).result).toEqual({
    events: [report.result],
  });
});

test("a task reports its completion once, and a second one is refused without an event", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const task = await enable(daemon, SEAT);
  const done = await cli(daemon, SEAT, "report", task.id, "completion");
  expect(done).toMatchObject({ ok: true });
  expect(await cli(daemon, SEAT, "report", task.id, "completion")).toMatchObject({
    ok: false,
    error: "BACKEND_DENIED",
  });
  expect((await cli(daemon, SEAT, "events", task.id)).result).toEqual({ events: [task.event, done.result] });
});

test("a seat or role hears PRINCIPAL_DENIED whatever it sends, never a hint of the schema", async () => {
  const daemon = await cleanups.startDaemon({ roles: ["operator"] });
  const spawned = unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const malformed: JsonObject[] = [
    {},
    { seat: SEAT, action: "bogus" },
    { seat: SEAT, action: "enable", [FIELDS.episode]: "not-a-uuid", role: "worker" },
    { seat: SEAT, action: "events", [FIELDS.task]: EPISODE, timeoutMs: -1 },
  ];
  for (const token of [spawned.token, await daemon.root.readRoleToken("operator")]) {
    const request = await wire(daemon, token);
    for (const args of malformed) {
      expect(await request(args)).toMatchObject({ ok: false, error: "PRINCIPAL_DENIED" });
    }
  }
  const host = await wire(daemon);
  for (const args of malformed) {
    expect(await host(args)).toMatchObject({ ok: false, error: "MALFORMED" });
  }
});

test("--timeout bounds an up-to-date reader, within the daemon's longest wait and only for events", async () => {
  const daemon = await cleanups.startDaemon();
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  const task = await enable(daemon, SEAT);
  const bounded = await drive(
    daemon.root,
    cli(daemon, SEAT, "events", task.id, task.first, "--timeout", "100ms"),
  );
  expect(bounded).toMatchObject({ ok: true, result: { events: [] } });
  for (const words of [
    ["events", task.id, task.first, "--timeout", "295s"],
    ["disable", "--timeout", "1s"],
  ]) {
    const refused = await seatdAt(daemon.home.rootDir, ["task-signals", SEAT, ...words, "--json"]);
    expect(refused.exitCode).toBe(2);
    expect(jsonOf(refused)).toMatchObject({ ok: false, error: "USAGE" });
  }
  expect((await cli(daemon, SEAT, "events", task.id)).result).toEqual({ events: [task.event] });
});
