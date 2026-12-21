/*
 * The help words of `seatd wait`, which waits on one seat's state or, with --capacity, for a seat slot. The help tables
 * take them from here by one line each.
 */

export const WAIT_USAGE: Readonly<Record<"wait", readonly [synopsis: string, summary: string]>> = {
  wait: [
    "wait <seat> [--until <states>] [--silent-for <duration>] [--timeout <duration>] | wait --capacity [--timeout <duration>]",
    "subscribe and block at zero polling cost until the seat reaches one of the states (idle, waiting, working, dead/exited; default idle,waiting,dead), returning its status and latest reply; silent, with --silent-for, matches once the seat has printed nothing that long, whatever its processes do; with --capacity, block until a spawn would be admitted, by the daemon's own admission test, and print the count (a hint, not a reservation: the next spawn decides)",
  ],
};

export const WAIT_EXAMPLES: Readonly<Record<"wait", readonly (readonly string[])[]>> = {
  wait: [
    ["wait", "demo"],
    ["wait", "demo", "--until", "dead,silent", "--silent-for", "10m", "--timeout", "1h", "--json"],
    ["wait", "--capacity", "--timeout", "10m", "--json"],
  ],
};

export const WAIT_NOTE =
  "wait watches the seat's assessed activity (idle, waiting, working, dead), not its output. " +
  "Use subscribe for output events, or read-screen and capture for text. " +
  "wait --capacity answers when a spawn refused SEAT_CAPACITY_EXHAUSTED would be admitted; " +
  "a daemon without the capacity-wait capability is refused UNSUPPORTED, one that goes away DAEMON_LOST, " +
  "and one that quiesced for a restart QUIESCED.";

export const WAIT_TIMEOUT_LABEL =
  "the seat did not reach the states, or no seat slot opened, before --timeout (WAIT_TIMEOUT)";

export const CAPACITY_FLAG_WORDS: Readonly<Record<string, string>> = {
  "--capacity": "wait for a seat slot instead of a seat: return once a spawn would be admitted",
};

export const WAIT_OPERAND = {
  label: "[<seat>]",
  description: "the seat to wait on; none with --capacity",
} as const;
