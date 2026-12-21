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
