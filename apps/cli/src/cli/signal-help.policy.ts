/*
 * The help words of `seatd signal`, which sends one named signal to a seat's leader process. The help tables take them
 * from here by one line each.
 */

export const SIGNAL_USAGE: readonly [synopsis: string, summary: string] = [
  "signal <seat> <signal>",
  "send one signal (TERM, INT, HUP, USR1, USR2 or KILL, by name) to the seat's leader process and to nothing else; exits 4 when it was not sent",
];

export const SIGNAL_SUMMARY = "send TERM, INT, HUP, USR1, USR2 or KILL to a seat's leader";

export const SIGNAL_NOTE =
  "The signal goes to the seat's leader process only, as kill -TERM <pid> would, and not to its children; stop " +
  "ends the whole seat. Immediately before signalling, seatd checks that the process is still the one it recorded " +
  "as the seat's leader, by its start time as well as its number, so a number another program has since taken is " +
  "not signalled, and an ended process is sent nothing. A gap of microseconds remains between that check and the " +
  "signal, as in stop. Names, not numbers: TERM, INT, HUP, " +
  "USR1, USR2 and KILL, with or without SIG. STOP, TSTP and CONT are left out because they freeze a seat in a " +
  "state seatd does not track, QUIT because it writes a core file, and WINCH because resize sends it with the " +
  "size. Only sent means the signal was delivered. Exit 4, NOT_SENT, means nothing was: the leader had ended " +
  "(gone), the system refused, or seatd could not confirm which process is the leader (unknown). A seat that " +
  "is not running is exit 3.";

export const SIGNAL_EXAMPLES: readonly (readonly string[])[] = [
  ["signal", "demo", "TERM"],
  ["signal", "demo", "USR1", "--root", "/tmp/seatd-root"],
  ["signal", "demo", "TERM", "--json"],
];
