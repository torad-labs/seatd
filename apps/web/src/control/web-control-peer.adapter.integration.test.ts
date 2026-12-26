import { expect, test } from "bun:test";
import type { ControlPeer } from "@seatd/host/control-peer";
import { createGatewayWorld } from "../server/_gateway-world.adapter.ts";
import { requireManagementPeer } from "./web-control-peer.adapter.ts";

test("a numeric web connector needs the daemon's explicit permission even after prior success", async () => {
  const world = await createGatewayWorld();
  try {
    const identity = (): ControlPeer => ({ pid: process.pid, start: "1", numeric: true });
    await requireManagementPeer(world.rootDir, identity);
    world.daemon.scopedPid = process.pid;
    await expect(requireManagementPeer(world.rootDir, identity)).rejects.toThrow("unscoped");
  } finally {
    await world.stop();
  }
});
