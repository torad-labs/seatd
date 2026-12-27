import { expect, test } from "bun:test";
import { MAX_PROGRAM_PLAN_BYTES as MAX_PLAN_BYTES } from "@seatd/client/program-frames";
import { on, program } from "@seatd/program/program";
import { type CheckObjective, compileProgram } from "@seatd/program/reactions";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { HOST_TOKEN, standIn } from "../run/_daemon-stand-in.ts";
import { client } from "./client.adapter.ts";
import { exchangeDedicated as exchange } from "./socket.adapter.ts";

function echo(request: JsonValue): Promise<JsonValue> {
  return Promise.resolve(request);
}

test("attaching sends the child as a plan, separate from starting it or inspecting its own links", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], { program: echo });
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
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], { program: echo });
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

test("a disconnect on a large plan identifies framing compatibility without assuming an old daemon", async () => {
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
    const small = { action: "list" };
    const large = { action: "list", pad: "n".repeat(MAX_PLAN_BYTES / 2) };
    await expect(exchange(path, large)).rejects.toThrow("delivery is unknown");
    await expect(exchange(path, small)).rejects.toThrow(GONE);
  } finally {
    old.stop(true);
  }
});

const REFUSED = /Program input too large|the plan is 1\d{6} bytes, and a run takes at most 1048576/u;

test("a plan no run would take does not pass a check, which says how large it is and may be", async () => {
  using dir = replayDirectory();
  const objective: CheckObjective = {
    action: "work",
    timeoutMs: 1000,
    contract: {
      scope: "desk",
      limit: 1,
      proof: "done",
      effects: { work: { input: {}, outcomes: { done: {} } } },
    },
  };
  const spec = `${dir.path}/spec.json`;
  await Bun.write(spec, JSON.stringify(objective));
  const checked = async (padding: number): Promise<unknown> => {
    const plan = compileProgram(
      program({
        name: "sized",
        initial: { pad: "n".repeat(padding) },
        reducers: [],
        rules: [
          on({ id: "start", when: "program.started" }, ({ request }) => request("work", {})),
          on({ id: "done", when: "done" }, ({ stop }) => stop("success")),
        ],
      }),
      objective,
    );
    const path = `${dir.path}/plan.json`;
    await Bun.write(path, JSON.stringify(plan));
    return client(["check", path, "--spec", spec]).catch((error: unknown) => error);
  };
  expect(await checked(MAX_PLAN_BYTES / 2)).toMatchObject({ ok: true });
  expect(String(await checked(MAX_PLAN_BYTES))).toMatch(REFUSED);
});

test("the program socket receives the selected slot and the exact abandoned run", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], { program: echo });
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
  const receiptFile = `${dir.path}/receipt.json`;
  const sampleReceipt = {
    request: { operation: "op-1", action: "work", arguments: {} },
    application: "app-1",
    outcome: "done",
    fields: {},
  };
  await Bun.write(receiptFile, JSON.stringify(sampleReceipt));
  expect(await client(["receipt", "lot", receiptFile, ...root])).toMatchObject({
    id: "lot",
    action: "receipt",
    operation: "op-1",
    receipt: { application: "app-1", outcome: "done", fields: {} },
  });
  expect(await client(["reconcile", "lot", receiptFile, ...root])).toMatchObject({
    id: "lot",
    action: "reconcile",
    operation: "op-1",
    receipt: { application: "app-1", outcome: "done", fields: {} },
  });
  expect(await client(["reconcile", "lot", ...root])).toMatchObject({
    id: "lot",
    action: "reconcile",
  });
  await expect(client(["abandon", "lot", "0", ...root])).rejects.toThrow("abandon ID SLOT RUN");
  await expect(client(["cancel", "lot", ...selected])).rejects.toThrow();
});

test("the host grants a reader on one run, annotates an operation and revokes that revision", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], { program: echo });
  const root = ["--root", dir.path];
  const id = "release";
  const host = { id, token: HOST_TOKEN };
  const profile = { id: "report", revision: 2, reader: "audit", fields: ["size"], retention: 8 };
  const record = { key: "bundle", version: 1, operation: "pack", kind: "measured", fields: { size: 23 } };
  const file = `${dir.path}/input.json`;
  await Bun.write(file, JSON.stringify(profile));
  expect(await client([...root, "subscribe", id, file])).toEqual({ ...host, action: "subscribe", profile });
  await Bun.write(file, JSON.stringify(record));
  expect(await client([...root, "annotate", id, file])).toEqual({ ...host, action: "annotate", record });
  expect(await client([...root, "revoke", id, profile.id, "2"])).toEqual({
    ...host,
    action: "revoke",
    subscriber: profile.id,
    revision: profile.revision,
  });
  const reader = [...root, "--role", profile.reader];
  for (const action of ["subscribe", "annotate"]) {
    await expect(client([...reader, action, id, file])).rejects.toThrow("--role");
  }
  await expect(client([...reader, "revoke", id, profile.id, "2"])).rejects.toThrow("--role");
});

test("reading, acknowledging and choosing use the caller's credential outside the selection", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], { program: echo });
  const root = ["--root", dir.path];
  const role = "audit";
  const token = "a".repeat(HOST_TOKEN.length);
  await Bun.write(`${dir.path}/${role}.token`, token);
  const id = "release";
  const selection = { run: id, decision: "package", revision: 3, checkpoint: "current", option: "no" };
  const file = `${dir.path}/selection.json`;
  await Bun.write(file, JSON.stringify(selection));
  const key = [id, "report", "2"];
  const callers = [
    { flags: root, proof: { id, token: HOST_TOKEN } },
    { flags: [...root, "--role", role], proof: { id, role, token } },
  ];
  for (const { flags, proof } of callers) {
    const address = { ...proof, subscriber: "report", revision: 2 };
    expect(await client([...flags, "deltas", ...key, "0", "7"])).toEqual({
      ...address,
      action: "deltas",
      after: 0,
      limit: 7,
    });
    expect(await client([...flags, "ack", ...key, "5"])).toEqual({ ...address, action: "ack", through: 5 });
    expect(await client([...flags, "menu", id])).toEqual({ ...proof, action: "menu" });
    expect(await client([...flags, "select", id, file])).toEqual({ ...proof, action: "select", selection });
  }
});

test("service commands require bounded input and exact cursors even with an inferred root", async () => {
  using dir = replayDirectory();
  const root = ["--root", dir.path];
  const file = `${dir.path}/large.json`;
  await Bun.write(file, JSON.stringify("x".repeat(MAX_PLAN_BYTES)));
  for (const action of ["subscribe", "annotate", "select"]) {
    await expect(client([...root, action, "run", file])).rejects.toThrow("too large");
    await expect(client([action, "run", file])).rejects.toThrow("too large");
  }
  await expect(client(["menu", "run", "--program-root", dir.path])).rejects.toThrow();
  await expect(client([...root, "menu", "run"])).rejects.toThrow("start seatd daemon");
  const key = ["run", "report"];
  await expect(client([...root, "revoke", ...key, "2.5"])).rejects.toThrow("revision");
  await expect(client([...root, "deltas", ...key, "2", "-1", "4"])).rejects.toThrow("after");
  await expect(client([...root, "deltas", ...key, "2", "0", "0"])).rejects.toThrow("limit");
  await expect(client([...root, "ack", ...key, "2", "9007199254740993"])).rejects.toThrow("through");
  await expect(client([...root, "ack", ...key, "2"])).rejects.toThrow();
});

test("replay rejects TypeScript without executing the declaration", async () => {
  using dir = replayDirectory();
  const file = `${dir.path}/replay.ts`;
  const marker = `${dir.path}/dispatched`;
  await Bun.write(file, `await Bun.write(${JSON.stringify(marker)},"started"); export default {};`);
  const entry = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
  const child = Bun.spawnSync([process.execPath, entry, "client", "replay", file, "absent.json"]);
  expect(child.exitCode).not.toBe(0);
  expect(child.stderr.toString()).toContain("data-only");
  expect(await Bun.file(marker).exists()).toBe(false);
});

test("reconcile uses the original operation and does not send the request twice", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], { program: echo });
  const root = ["--root", dir.path];
  const file = `${dir.path}/receipt.json`;
  const request = { operation: "review:3", action: "check" };
  const receipt = { application: "revision-3", outcome: "Checked" };
  await Bun.write(file, JSON.stringify({ ...receipt, request }));
  const reply = await client([...root, "reconcile", "review", file]);
  expect(reply).toEqual({
    id: "review",
    token: HOST_TOKEN,
    action: "reconcile",
    operation: request.operation,
    requestDigest: Bun.CryptoHasher.hash("sha256", JSON.stringify(request), "hex"),
    receipt,
  });
  for (const action of ["receipt", "recover", "answer"]) {
    expect(await client([...root, action, "review", file])).toEqual({ ...reply, action });
  }
  expect(await client([...root, "reconcile", "review"])).toEqual({
    id: "review",
    token: HOST_TOKEN,
    action: "reconcile",
  });
});
