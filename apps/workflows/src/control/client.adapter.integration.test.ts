import { expect, test } from "bun:test";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { HOST_TOKEN, standIn } from "../run/_daemon-stand-in.ts";
import { planOf, worker } from "../run/_fixtures.ts";
import { client } from "./client.adapter.ts";
import { exchange, serve } from "./socket.adapter.ts";
import { MAX_PLAN_BYTES } from "./workflow-frames.policy.ts";

test("attaching sends the child as a plan, separate from starting it or inspecting its own links", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], {});
  using _service = serve(`${dir.path}/workflows.sock`, (request) => Promise.resolve(request));
  const root = ["--root", dir.path];
  const file = `${dir.path}/child.json`;
  const child = { version: 3, objective: { name: "lint" } };
  await Bun.write(file, JSON.stringify(child));
  const link = { id: "release", port: "check", trigger: "tag", token: HOST_TOKEN };
  const key = [link.id, link.port, link.trigger];
  expect(await client([...root, "attach", ...key, "7", file])).toEqual({
    action: "attach",
    ...link,
    revision: 7,
    child,
  });
  expect(await client([...root, "trigger", ...key, "1"])).toEqual({ action: "trigger", ...link, epoch: 1 });
  const id = `child:${crypto.randomUUID()}`;
  expect(await client([...root, "links", id])).toEqual({ action: "links", id, token: HOST_TOKEN });
  await expect(client([...root, "attach", ...key, "1.5", file])).rejects.toThrow("revision");
  await expect(client(["links", id, "--program-root", dir.path])).rejects.toThrow();
});

test("handoff uses the successor credential only for readiness, activation and later triggers", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], {});
  using _service = serve(`${dir.path}/workflows.sock`, (request) => Promise.resolve(request));
  const role = "builder";
  const token = "b".repeat(HOST_TOKEN.length);
  await Bun.write(`${dir.path}/${role}.token`, token);
  const link = { id: "release", port: "check", trigger: "tag" };
  const key = [link.id, link.port, link.trigger];
  const root = ["--root", dir.path];
  const successor = [...root, "--role", role];
  const host = { ...link, token: HOST_TOKEN, epoch: 1 };
  const next = { ...link, role, token };
  for (const action of ["prepare", "barrier"]) {
    expect(await client([...root, action, ...key, "1"])).toEqual({ action, ...host });
    await expect(client([...successor, action, ...key, "1"])).rejects.toThrow("--role");
  }
  expect(await client([...successor, "ready", ...key, "1"])).toEqual({ action: "ready", ...next, epoch: 1 });
  for (const action of ["activate", "trigger"]) {
    expect(await client([...successor, action, ...key, "2"])).toEqual({ action, ...next, epoch: 2 });
    await expect(client([...root, action, ...key, "2"])).rejects.toThrow("--role");
  }
  await expect(client([...successor, "ready", ...key, "2"])).rejects.toThrow("epoch");
  await expect(client([...successor, "trigger", ...key, "1"])).rejects.toThrow("--role");
  await expect(client([...successor, "links", link.id])).rejects.toThrow("--role");
});

const GONE = /^workflow service disconnected$/u;

test("a coordinator that hangs up on a large plan is said to be too old for it, and on a small one only to be gone", async () => {
  using dir = replayDirectory();
  const path = `${dir.path}/workflows.sock`;
  // What a coordinator from before requests came in pieces does with the first one.
  const old = Bun.listen({
    unix: path,
    socket: {
      data(socket: Bun.Socket): void {
        socket.terminate();
      },
    },
  });
  try {
    const small = { plan: planOf({ work: worker("done") }) };
    const large = { plan: { ...small.plan, name: "n".repeat(MAX_PLAN_BYTES / 2) } };
    await expect(exchange(path, large)).rejects.toThrow("restart one that was started before the upgrade");
    await expect(exchange(path, small)).rejects.toThrow(GONE);
  } finally {
    old.stop(true);
  }
});

const REFUSED = /the plan is 1\d{6} bytes, and a run takes at most 1048576/u;

test("a plan no run would take does not pass a check, which says how large it is and may be", async () => {
  using dir = replayDirectory();
  const checked = async (padding: number): Promise<unknown> => {
    const plan = { ...planOf({ work: worker("done") }), name: "n".repeat(padding) };
    const path = `${dir.path}/plan.json`;
    await Bun.write(path, JSON.stringify(plan));
    return client(["check", path]).catch((error: unknown) => error);
  };
  expect(await checked(MAX_PLAN_BYTES / 2)).toMatchObject({ ok: true });
  expect(String(await checked(MAX_PLAN_BYTES))).toMatch(REFUSED);
});

test("the program socket receives the selected slot and the exact abandoned run", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], {});
  using _service = serve(`${dir.path}/workflows.sock`, (request) => Promise.resolve(request));
  const root = ["--root", dir.path];
  const selected = [...root, "--slot", "0"];
  const slot = { id: "lot", slotId: "0" };
  for (const action of ["show", "replay", "cursors"]) {
    expect(await client([action, "lot", ...selected])).toMatchObject({ ...slot, action });
    expect(await client([action, "lot", ...root])).not.toHaveProperty("slotId");
  }
  const file = `${dir.path}/input.json`;
  const projection = { consumer: "audit", through: 3 };
  await Bun.write(file, JSON.stringify(projection));
  expect(await client(["project", "lot", file, ...selected])).toMatchObject({
    ...slot,
    action: "project",
    projection,
  });
  const observation = { kind: "fabric.torn" };
  await Bun.write(file, JSON.stringify(observation));
  expect(await client(["observe", "lot", file, ...selected])).toMatchObject({
    ...slot,
    action: "observe",
    observation,
  });
  const originalRun = "batch:first";
  expect(await client(["abandon", "lot", "0", originalRun, ...root])).toMatchObject({
    ...slot,
    action: "abandon",
    originalRun,
  });
  await expect(client(["abandon", "lot", "0", ...root])).rejects.toThrow("abandon ID SLOT RUN");
  await expect(client(["cancel", "lot", ...selected])).rejects.toThrow();
});
