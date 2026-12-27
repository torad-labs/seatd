import { expect, it } from "bun:test";
import { connectPrograms } from "@seatd/client/program-client";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { HOST_TOKEN, standIn } from "../run/_daemon-stand-in.ts";
import { bindDaemonAddress } from "../run/daemon-address.adapter.ts";
import { type OwnerMatch, requireWorkflowPeer } from "./authority.adapter.ts";
import { exchangeDedicated as exchange, exchange as programExchange, serve } from "./socket.adapter.ts";

// These cases run both listeners and the peer lookup on the test event loop.
// Keep the real authentication deadline independent of concurrent fixture teardown.
const test: typeof it.serial = it.serial;
test("a scoped connector cannot use a host or role credential on the workflow socket", async () => {
  using dir = replayDirectory();
  const path = `${dir.path}/workflows.sock`;
  let scopedPid: number | undefined = process.pid;
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], {
    peerAuthority: ({ pid }: JsonObject) => ({ ok: true, result: { isAllowed: pid !== scopedPid } }),
  });
  using _service = serve(path, () => Promise.resolve("private state"));
  const request = { action: "show", token: HOST_TOKEN, pid: 1, start: "1" };
  for (const payload of [request, { ...request, role: "operator" }, request]) {
    expect(await exchange(path, payload)).toMatchObject({ ok: false });
  }
  scopedPid = undefined;
  expect(await exchange(path, request)).toEqual({ ok: true, reply: "private state" });
});

test("an older daemon cannot authorize the workflow socket by credential alone", async () => {
  using dir = replayDirectory();
  const path = `${dir.path}/workflows.sock`;
  using _daemon = standIn(dir.path, [], {});
  using _service = serve(path, () => Promise.resolve("private state"));
  expect(await exchange(path, { action: "show", token: HOST_TOKEN })).toMatchObject({ ok: false });
});

test("numeric workflow control requires a fresh affirmative decision on every request", async () => {
  using dir = replayDirectory();
  let isScoped = false;
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], {
    peerAuthority: ({ numeric }: JsonObject) => ({
      ok: true,
      result: { isAllowed: numeric === true && !isScoped },
    }),
  });
  const peer = { pid: process.pid, start: "1", numeric: true } as const;
  await requireWorkflowPeer(dir.path, peer);
  isScoped = true;
  await expect(requireWorkflowPeer(dir.path, peer)).rejects.toThrow("unscoped");
});

test("both program clients and Wire-1 share a custom socket without filename negotiation", async () => {
  using dir = replayDirectory();
  const socketPath = `${dir.path}/custom-control`;
  using _address = bindDaemonAddress(dir.path, socketPath);
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], {
    socketPath,
    program: (payload: JsonValue, authenticated: () => void, matches: OwnerMatch): Promise<string[]> => {
      if (
        !isJsonObjectValue(payload) ||
        typeof payload.token !== "string" ||
        !matches.accepts(payload.token)
      ) {
        throw new Error("Invalid token");
      }
      authenticated();
      return Promise.resolve(["running"]);
    },
  });
  const token = HOST_TOKEN;
  expect(await programExchange(socketPath, { action: "list", token })).toEqual({
    ok: true,
    reply: ["running"],
  });
  const sdk = connectPrograms(socketPath, { token });
  expect(await sdk.list()).toEqual(["running"]);
  const linked = await createSeatdClient({ socketPath, token });
  if (!linked.ok) {
    throw new Error(linked.error.kind);
  }
  try {
    expect(await linked.value.listPrograms()).toEqual(["running"]);
  } finally {
    linked.value.close();
  }
  expect(await programExchange(socketPath, { action: "list", token: "wrong" })).toMatchObject({
    ok: false,
  });
});

test("one authenticated client preserves child epochs and distinguishes child cancellation from parent cancellation", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], {
    program: (payload: JsonValue) => Promise.resolve(payload),
  });
  const connected = await createSeatdClient({
    socketPath: `${dir.path}/seatd.sock`,
    token: HOST_TOKEN,
    role: "editor",
  });
  if (!connected.ok) {
    throw new Error(connected.error.kind);
  }
  const { programs } = connected.value;
  const link = { id: "edition", port: "checks", trigger: "revision" };
  const initial = { ...link, epoch: 1 };
  const active = { ...link, epoch: 2 };
  const attach = { ...link, revision: 4, child: { name: "check" } };
  try {
    expect(await programs.attach(attach)).toMatchObject({ ...attach, action: "attach" });
    expect(await programs.links(link)).toMatchObject({ action: "links", id: link.id });
    expect(await programs.prepare(initial)).toMatchObject({ ...initial, action: "prepare" });
    expect(await programs.ready(initial)).toMatchObject({ ...initial, action: "ready", role: "editor" });
    expect(await programs.barrier(initial)).toMatchObject({ ...initial, action: "barrier" });
    expect(await programs.activate(active)).toMatchObject({ ...active, action: "activate" });
    expect(await programs.trigger(active)).toMatchObject({ ...active, action: "trigger" });
    expect(await programs.cancelChild(active)).toMatchObject({ ...active, action: "cancel", role: "editor" });
    expect(await programs.cancel(active)).not.toHaveProperty("port");
    expect(
      await programs.select({ id: link.id, selection: { option: "accept" }, servedCheckpoint: "revision-b" }),
    ).toMatchObject({
      action: "select",
      role: "editor",
      servedCheckpoint: "revision-b",
      selection: { option: "accept" },
    });
  } finally {
    connected.value.close();
  }
  await expect(programs.links(link)).rejects.toMatchObject({ code: "aborted" });
});

test("batch projection, reconciliation and archive preserve their distinct protocol addresses", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], {
    program: (payload: JsonValue) => Promise.resolve(payload),
  });
  const programs = connectPrograms(`${dir.path}/seatd.sock`, { token: HOST_TOKEN });
  const run = { id: "write" };
  const slot = { ...run, slotId: "proof" };
  const projection = { consumer: "quality", through: 7 };
  const abandoned = { ...slot, originalRun: "batch:original" };
  expect(await programs.withdraw(slot)).toMatchObject({ action: "withdraw", ...slot });
  expect(await programs.abandon(abandoned)).toMatchObject({ action: "abandon", ...abandoned });
  expect(await programs.cursors(slot)).toMatchObject({ action: "cursors", ...slot });
  expect(await programs.project({ ...slot, projection })).toMatchObject({
    action: "project",
    ...slot,
    projection,
  });
  expect(await programs.inspect(run)).toMatchObject({ action: "inspect", ...run });
  expect(await programs.reconcile(run)).toMatchObject({ ...run, action: "reconcile" });
  expect(await programs.recover(run)).toMatchObject({ ...run, action: "recover" });
  expect(await programs.archive(run)).toMatchObject({ action: "archive", ...run });
  expect(await programs.inventory()).toEqual({ action: "inventory", token: HOST_TOKEN });
});
