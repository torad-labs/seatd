import { createSystemClock } from "#adapters/system-clock/system-clock.adapter.ts";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import { runDaemonEntry } from "../src/daemon-entry.ts";
import { neverClosing } from "./_never-closing-inbox.ts";

/*
 * The daemon's own entry, run as a process of its own by daemon-hung-inbox.e2e.test.ts, with two edges given in place
 * of the real ones: the inbox sockets never finish closing, and the clock's timers run SPEED times faster, so the
 * force deadline the entry waits for passes in a second, not in fifteen.
 */

const SPEED = 15;

const system = createSystemClock();
const quick: Clock = {
  ...system,
  setTimer: (ms: number, run: () => void): TimerId => system.setTimer(ms / SPEED, run),
};

await runDaemonEntry([], { clock: quick, inboxListener: neverClosing() });
