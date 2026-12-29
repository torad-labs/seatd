import { expect, test } from "bun:test";
import { parseManagedRequest, readManagedReply } from "./managed-pipes.ts";

test("peer authority binds one process life and requires an explicit boolean decision", () => {
  const peer = { op: "peerAuthority", pid: 1, start: "1" } as const;
  expect(parseManagedRequest(peer)).toEqual({ ok: true, value: peer });
  const numeric = { ...peer, numeric: true } as const;
  expect(parseManagedRequest(numeric)).toEqual({ ok: true, value: numeric });
  expect(parseManagedRequest({ ...peer, numeric: false }).ok).toBe(false);
  expect(parseManagedRequest({ ...peer, numeric: "true" }).ok).toBe(false);
  for (const patch of [{ pid: 0 }, { start: "" }, { start: 1 }, { parent: 1 }]) {
    expect(parseManagedRequest({ ...peer, ...patch }).ok).toBe(false);
  }
  expect(readManagedReply("peerAuthority", { isAllowed: false }).ok).toBe(true);
  expect(readManagedReply("peerAuthority", { isAllowed: "false" }).ok).toBe(false);
});

test("a launch needs a complete workspace and argv, and delegates only explicit scoped grants; caller credentials are never accepted", () => {
  const template = {
    id: "script",
    workspace: "shared",
    cwd: "/tmp",
    adapter: "raw",
    argv: ["tool", "a; b", ""],
  } as const;
  const valid = { op: "launch", seat: "writer", session: "run", launchKey: "key", template } as const;
  expect(parseManagedRequest(valid)).toEqual({ ok: true, value: valid });
  const scoped = { ...valid, scoped: true } as const;
  expect(parseManagedRequest(scoped)).toEqual({ ok: true, value: scoped });
  for (const wrong of [false, null, "true", {}]) {
    expect(parseManagedRequest({ ...valid, scoped: wrong }).ok).toBe(false);
  }
  expect(parseManagedRequest({ ...scoped, binding: {} }).ok).toBe(false);
  for (const patch of [
    { workspace: "none" },
    { cwd: "." },
    { argv: [""] },
    { argv: ["tool", "a\u0000b"] },
    { env: {} },
  ]) {
    expect(parseManagedRequest({ ...valid, template: { ...template, ...patch } }).ok).toBe(false);
  }
  expect(parseManagedRequest({ ...valid, owner: "other" }).ok).toBe(false);
  const grant = { target: "reports", mode: "observe" } as const;
  const delegated = { ...scoped, realmPolicy: { grants: [grant] } } as const;
  expect(parseManagedRequest(delegated)).toEqual({ ok: true, value: delegated });
  expect(parseManagedRequest({ ...valid, realmPolicy: { grants: [grant] } }).ok).toBe(false);
  for (const invalid of [
    { mode: "host" },
    { target: "*" },
    { target: "host" },
    { target: "seat:reports" },
    { target: "../reports" },
    { target: "." },
    { partition: "unbound" },
    { relation: "owned-child" },
    { mode: "partitioned" },
    { admin: true },
  ]) {
    expect(parseManagedRequest({ ...scoped, realmPolicy: { grants: [{ ...grant, ...invalid }] } }).ok).toBe(
      false,
    );
  }
});
test("launch-only group, restore and takeOver fields are typed and cannot leak into unrelated operations", () => {
  const template = {
    id: "script",
    workspace: "shared",
    cwd: "/tmp",
    adapter: "raw",
    argv: ["tool"],
  } as const;
  const launch = { op: "launch", seat: "writer", session: "run", launchKey: "key", template } as const;
  const grouped = { ...launch, group: "batch-nightly" };
  expect(parseManagedRequest(grouped)).toEqual({ ok: true, value: grouped });
  expect(parseManagedRequest({ ...launch, group: null })).toEqual({ ok: true, value: launch });
  expect(parseManagedRequest({ ...launch, group: 1 })).toMatchObject({
    ok: false,
    error: { reason: "group must be a string" },
  });
  for (const field of [{ limits: { tasksMax: 1 } }, { work: "release" }]) {
    expect(parseManagedRequest({ ...grouped, ...field }).ok).toBe(false);
  }
  expect(parseManagedRequest({ op: "inspect", launchKey: "key", group: "batch" }).ok).toBe(false);
  const restored = { ...launch, restore: true } as const;
  expect(parseManagedRequest(restored)).toEqual({ ok: true, value: restored });
  for (const restore of [false, null, "true", {}]) {
    expect(parseManagedRequest({ ...launch, restore }).ok).toBe(false);
  }
  expect(parseManagedRequest({ op: "progress", launchKey: "key", episode: "seat_1" }).ok).toBe(true);
  expect(parseManagedRequest({ op: "progress", launchKey: "key" }).ok).toBe(false);
  // A launch names the holder it takes its session from by that holder's key, never by a yes or a no.
  const taking = { ...launch, takeOver: "holder" } as const;
  expect(parseManagedRequest(taking)).toEqual({ ok: true, value: taking });
  for (const takeOver of [true, false, null, "", 1, {}]) {
    expect(parseManagedRequest({ ...launch, takeOver }).ok).toBe(false);
  }
  expect(parseManagedRequest({ op: "inspect", launchKey: "key", takeOver: "holder" }).ok).toBe(false);
  const receipt = {
    launchKey: "key",
    seat: "writer",
    session: "run",
    declaration: "script",
    cwd: "/tmp",
    directory: "/root/journal",
    status: "exited",
  };
  const restore = { state: "waiting", starts: 1, limit: 3, reason: "its program exited with 3" };
  expect(readManagedReply("progress", { ...receipt, restore }).ok).toBe(true);
  for (const wrong of [{ ...restore, state: "later" }, { ...restore, starts: -1 }, "waiting", null]) {
    expect(readManagedReply("inspect", { ...receipt, restore: wrong }).ok).toBe(false);
  }
  // The answer to a launch may say what it ended: a launch, its episode if it had one, one of three words.
  const tookOver = { launchKey: "holder", episode: "seat_1", turn: "running" };
  expect(readManagedReply("launch", { ...receipt, tookOver }).ok).toBe(true);
  const neverBound = { launchKey: "holder", turn: "unknown" };
  expect(readManagedReply("launch", { ...receipt, tookOver: neverBound }).ok).toBe(true);
  for (const patch of [{ turn: "busy" }, { launchKey: "" }, { episode: "holder" }]) {
    expect(readManagedReply("launch", { ...receipt, tookOver: { ...tookOver, ...patch } }).ok).toBe(false);
  }
  expect(readManagedReply("launch", { ...receipt, tookOver: "holder" }).ok).toBe(false);
});
test("attempt, episode, action, send and bundle guards reject malformed fences", () => {
  const work = { op: "cancel", id: "a", episode: "seat_10", attempt: 1 };
  expect(parseManagedRequest(work).ok).toBe(true);
  expect(parseManagedRequest({ ...work, episode: "writer" }).ok).toBe(false);
  expect(parseManagedRequest({ ...work, attempt: 0 }).ok).toBe(false);
  expect(parseManagedRequest({ op: "reserve", bundle: "run", ids: ["a", "a"] }).ok).toBe(false);
  expect(parseManagedRequest({ op: "reserve", bundle: "run", ids: [] }).ok).toBe(false);
  expect(
    parseManagedRequest({
      op: "action",
      launchKey: "key",
      episode: "seat_1",
      action: { class: "control", kind: "input" },
    }).ok,
  ).toBe(false);
  expect(readManagedReply("action", { receipt: null }).ok).toBe(false);
  expect(readManagedReply("lookup", { receipt: null }).ok).toBe(true);
  // Words for a session's holder name the session, an id and the text, and no launch or episode.
  const words = { op: "send", session: "run", id: "one", text: "hello  there\n" } as const;
  expect(parseManagedRequest(words)).toEqual({ ok: true, value: words });
  for (const patch of [{ launchKey: "key" }, { episode: "seat_1" }, { id: "" }, { text: 1 }]) {
    expect(parseManagedRequest({ ...words, ...patch }).ok).toBe(false);
  }
  for (const missing of ["session", "id", "text"] as const) {
    const { [missing]: _left, ...rest } = words;
    expect(parseManagedRequest(rest).ok).toBe(false);
  }
  const taken = { sender: "writer", id: "one", generation: 1, seq: 1, outcome: "accepted" };
  const sent = { receipt: taken, launchKey: "key", episode: "seat_1" };
  expect(readManagedReply("send", sent).ok).toBe(true);
  for (const patch of [{ receipt: null }, { launchKey: "" }, { episode: "writer" }]) {
    expect(readManagedReply("send", { ...sent, ...patch }).ok).toBe(false);
  }
});
test("a ready scoped launch must prove the exact generation and realm", () => {
  const ready = {
    launchKey: "key",
    seat: "writer",
    session: "run",
    declaration: "script",
    cwd: "/tmp",
    directory: "/root/journal",
    status: "ready",
    episode: "seat_1",
    origin: "seat_1",
    source: "source",
    generation: 1,
    child: 1,
  };
  const scoped = { ...ready, scoped: true };
  const realm = { run: "run", id: "realm", revision: 1 };
  const binding = { launch: "launch", realm, child: "child", generation: 1 };
  expect(readManagedReply("inspect", ready).ok).toBe(true);
  expect(readManagedReply("inspect", scoped).ok).toBe(false);
  expect(readManagedReply("inspect", { ...scoped, binding }).ok).toBe(true);
  for (const patch of [{ generation: 2 }, { child: 1 }, { realm: { ...realm, revision: 0 } }]) {
    expect(readManagedReply("inspect", { ...scoped, binding: { ...binding, ...patch } }).ok).toBe(false);
  }
});

test("inspection carries only a valid assignment fence", () => {
  const launch = {
    launchKey: "key",
    seat: "writer",
    session: "run",
    declaration: "script",
    cwd: "/tmp",
    directory: "/root/journal",
    status: "settled",
    episode: "seat_1",
  };
  expect(readManagedReply("inspect", { ...launch, assignment: { id: "work", attempt: 1 } }).ok).toBe(true);
  for (const assignment of [{ id: "", attempt: 1 }, { id: "work", attempt: 0 }, { id: "work" }, null]) {
    expect(readManagedReply("inspect", { ...launch, assignment }).ok).toBe(false);
  }
});
