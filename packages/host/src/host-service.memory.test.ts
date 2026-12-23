import { expect, test } from "bun:test";
import { createHostServiceMemory } from "./host-service.memory.ts";

test("readiness is idempotent across a failed heartbeat and recovery", async () => {
  const hostService = createHostServiceMemory({ isManaged: true });
  expect((await hostService.ready()).ok).toBe(true);
  hostService.failHeartbeats("offline");
  expect(await hostService.heartbeat()).toEqual({ ok: false, error: { reason: "offline" } });
  hostService.acceptHeartbeats();
  expect((await hostService.ready()).ok).toBe(true);
  expect((await hostService.heartbeat()).ok).toBe(true);
  expect((await hostService.stopping()).ok).toBe(true);
  expect(hostService.told().map((notice) => notice.message)).toEqual(["ready", "heartbeat", "stopping"]);
});
