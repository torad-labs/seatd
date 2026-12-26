import { expect, test } from "bun:test";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { planOf, worker } from "../run/_fixtures.ts";
import { client } from "./client.adapter.ts";
import { exchange, serve } from "./socket.adapter.ts";
import { MAX_PLAN_BYTES } from "./workflow-frames.policy.ts";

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
