import { expect, test } from "bun:test";
import { parseManagedRequest, readManagedReply } from "./managed-pipes.ts";

test("a launch needs a complete workspace and argv; caller credentials are never accepted", () => {
  const template = {
    id: "script",
    workspace: "shared",
    cwd: "/tmp",
    adapter: "raw",
    argv: ["tool", "a; b", ""],
  } as const;
  const valid = { op: "launch", seat: "writer", session: "run", launchKey: "key", template } as const;
  expect(parseManagedRequest(valid)).toEqual({ ok: true, value: valid });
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
});
test("a launch names its group and nothing else of a placement, and a null group is none", () => {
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
});
test("a launch asks to come back with true alone, and says how that stands", () => {
  const template = {
    id: "script",
    workspace: "shared",
    cwd: "/tmp",
    adapter: "raw",
    argv: ["tool"],
  } as const;
  const launch = { op: "launch", seat: "writer", session: "run", launchKey: "key", template } as const;
  const restored = { ...launch, restore: true } as const;
  expect(parseManagedRequest(restored)).toEqual({ ok: true, value: restored });
  for (const restore of [false, null, "true", {}]) {
    expect(parseManagedRequest({ ...launch, restore }).ok).toBe(false);
  }
  expect(parseManagedRequest({ op: "progress", launchKey: "key", episode: "seat_1" }).ok).toBe(true);
  expect(parseManagedRequest({ op: "progress", launchKey: "key" }).ok).toBe(false);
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
});
test("attempt, episode, action and bundle guards reject malformed fences", () => {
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
