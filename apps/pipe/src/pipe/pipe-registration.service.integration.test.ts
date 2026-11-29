import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { argvFor, inScene, SCOPE, SEAT, until } from "./_pipe-scene.ts";
import { UNKNOWN_TOKEN } from "./_pipe-stand-in.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * A pipe seat registering its running program again with a restarted seatd whose fleet is full (32-pipe-seats.md
 * section 4): a full fleet stays full, so the launcher takes the refusal as final, says so once, and leaves seatd
 * alone, instead of asking again each second and having seatd scan its scopes each time. The refusal that does clear,
 * a survivor scan that has not answered yet, is retried in pipe-run.service.integration.test.ts.
 */

/** Long enough for several of the launcher's reconnects, which the host fake shortens. */
const SEVERAL_RECONNECTS_MS = 60;
const FULL_FLEET_REASON = "SEAT_CAPACITY_EXHAUSTED: 4/4 seats occupied (4 live, 0 exited-with-pending-scope)";
const FULL_FLEET: JsonValue = { ok: false, error: "BACKEND_DENIED", reason: FULL_FLEET_REASON };

test("takes a full fleet's capacity refusal as final, and asks seatd no more", async () => {
  await inScene({}, async ({ daemon, host, deps, lines }) => {
    host.onStart((process) => {
      process.moveTo(SCOPE);
    });
    const running = runPipe(argvFor(daemon.root), deps);
    await until(() => daemon.reports().length === 1, "the start report");

    daemon.restart({ pipeSpawn: FULL_FLEET, identify: UNKNOWN_TOKEN });
    const refused = `seatd-pipe: seatd would not register seat ${SEAT} again: ${FULL_FLEET_REASON}`;
    await until(() => lines.includes(refused), "the refusal said");
    await Bun.sleep(SEVERAL_RECONNECTS_MS);
    expect(daemon.sent("pipeSpawn")).toHaveLength(2);
    expect(lines.some((line) => line.includes("retrying"))).toBe(false);

    host.started[0]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
