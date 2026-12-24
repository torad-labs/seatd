import { expect, test } from "bun:test";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { builder, DECLARE_ARGS, harness, refusalOf } from "./_dispatch-world.ts";

/*
 * Every verb that ends a seat, asked of the seat whose program is the daemon itself: each is refused at once with the
 * reason, and the daemon's process is sent nothing.
 */

/** The pid of the world's first process, which is the daemon's own here. */
const DAEMON_PID = 4000;
const REASON = "seat builder-a runs this daemon, which never ends itself: stop the daemon instead";

const REFUSALS: readonly { readonly verb: string; readonly code: WireFailure["code"] }[] = [
  { verb: "kill", code: "BACKEND_DENIED" },
  { verb: "stop", code: "BACKEND_DENIED" },
  { verb: "respawn", code: "BACKEND_DENIED" },
  { verb: "restart", code: "SPAWN_FAILED" },
];

test("no lifecycle verb ends the seat running the daemon", async () => {
  const world = harness({ daemonPid: DAEMON_PID });
  await world.run("declare", DECLARE_ARGS);
  const { spawned, process } = await world.features.spawnSeat("builder-a");
  expect(spawned.pid).toBe(DAEMON_PID);
  for (const { verb, code } of REFUSALS) {
    expect(refusalOf(await world.run(verb, { seat: "builder-a" })), verb).toEqual({ code, reason: REASON });
    expect(process.signals, verb).toEqual([]);
    expect(world.features.seats.isAlive(builder), verb).toBe(true);
  }
});
