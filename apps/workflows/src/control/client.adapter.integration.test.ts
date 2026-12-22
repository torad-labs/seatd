import { expect, test } from "bun:test";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { planOf, worker } from "../run/_fixtures.ts";
import { client } from "./client.adapter.ts";
import { exchange } from "./socket.adapter.ts";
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
