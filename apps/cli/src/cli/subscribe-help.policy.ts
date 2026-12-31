/*
 * The help words of `seatd subscribe`, which follows one seat, a group, every seat, or, with --memory-below, the host's
 * available memory. The help tables take them from here by one line each.
 */

export const SUBSCRIBE_USAGE: Readonly<Record<"subscribe", readonly [synopsis: string, summary: string]>> = {
  subscribe: [
    "subscribe (<seat> [--silent-for <duration>] [--events <kinds>] | (--group <group> | --all) [--events <kinds>] [--requester <principal>] [--assessed] | --memory-below <size> [--memory-recovered <size>]) [--until-stdin-closes]",
    "print one line when the daemon accepts, then one line for each event as it comes (output, screen-hash-change, exit, diverged for a seat, narrowed at the daemon socket with --events to output, screen-hash-change, exit/exited/dead, activity, idle, waiting, working, silent, resumed, and with --silent-for silent once it has printed nothing that long, with silentForMs, lastOutputAt, processCount and cpuDeltaTicks, and resumed when it prints again; spawned, activity, output, exit, diverged with seat, group, pid, io, activity and seq for --group or --all, and with --events only those kinds besides diverged, with --requester only seats that principal launched, with --assessed activity events also carry assessedActivity and one comes when it changes; with --memory-below and no seat, memory-low once the host's available memory is below that size, at once when it already is, and memory-recovered once it is back at --memory-recovered), until stopped; the lines name what happened and carry none of the seat's text; ends when its output is closed, and exits 4 when the connection ends; with --until-stdin-closes it also ends when its standard input ends, so a caller that hands it a pipe takes it along when the caller dies",
  ],
};

export const SUBSCRIBE_EXAMPLES: Readonly<Record<"subscribe", readonly (readonly string[])[]>> = {
  subscribe: [
    ["subscribe", "demo", "--silent-for", "10m"],
    ["subscribe", "--group", "workers", "--events", "spawned,exit", "--json"],
    ["subscribe", "--memory-below", "14G", "--until-stdin-closes", "--json"],
  ],
};

export const SUBSCRIBE_NOTE =
  "--memory-below reads the Linux kernel's available memory (MemAvailable), not its free memory, and only reports: " +
  "seatd stops nothing over it. A host with no such figure, macOS among them, is refused BACKEND_DENIED.";

export const MEMORY_WATCH_FLAG_WORDS: Readonly<Record<string, string>> = {
  "--memory-below":
    "follow the host's available memory instead of seats: say so once when it drops below this size, such as 14G",
  "--memory-recovered":
    "the size at which that memory has recovered, above --memory-below (default: a tenth above it)",
};
