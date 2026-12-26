import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { HOST_TOKEN, standIn } from "../run/_daemon-stand-in.ts";
import { requireWorkflowPeer } from "./authority.adapter.ts";
import { exchange, serve } from "./socket.adapter.ts";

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
