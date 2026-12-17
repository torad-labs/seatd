import type { ProcessFact, Read, RunState } from "../process-facts.port.ts";
import { type ProcessStart, parseProcessStart } from "../process-start.ts";

/*
 * A Linux process's stat line, `/proc/<pid>/stat` (proc(5)), read as the ProcessFacts contract names it. Nothing here
 * does I/O.
 */

/** `/proc/<pid>/stat` is one short line; a longer one is no stat line this reader trusts. */
const MAX_STAT_BYTES = 4096;
/** The fields' places after the command's closing parenthesis, where the state is 0 (proc(5)). */
const PARENT = 1;
const GROUP = 2;
const TERMINAL = 4;
const FOREGROUND_GROUP = 5;
const USER_TICKS = 11;
const SYSTEM_TICKS = 12;
const START = 19;
/** The number of threads the process has, after the command (proc(5)). */
const THREADS = 17;
/** The state of a process that has exited and is left unreaped (proc(5)). */
const ZOMBIE = "Z";
/** The one thread an unreaped process keeps once every other has ended: its first, which the parent reaps. */
const LAST_THREAD = 1;
/** proc(5) prints the terminal's device number signed; a device past 2^31 reads negative, and is this much more. */
const UNSIGNED_DEVICE_RANGE = 4_294_967_296;
/** Linux's user clock runs at 100 Hz, so one tick of CPU time is this many microseconds. */
const USEC_PER_TICK = 10_000;
const WHITESPACE = /\s+/u;
const DECIMAL = /^-?\d+$/u;

/** proc(5)'s state letters, as the contract names them; `Z`, `X` and `x` are a process that is gone. */
const RUN_STATES: ReadonlyMap<string, RunState | "gone"> = new Map([
  ["R", "running"],
  ["S", "sleeping"],
  ["I", "sleeping"],
  ["D", "blocked"],
  ["T", "stopped"],
  ["t", "stopped"],
  ["Z", "gone"],
  ["X", "gone"],
  ["x", "gone"],
]);

function unreadable<Value>(reason: string): Read<Value> {
  return { kind: "unreadable", reason };
}

/** The device number as stat(2) gives it in `rdev`, so a terminal's holder can compare the two. */
function unsignedDevice(printed: number): number {
  if (printed < 0) {
    return printed + UNSIGNED_DEVICE_RANGE;
  }
  return printed;
}

/** The numbers at these places, or undefined when any is not one. */
function numbersAt(fields: readonly string[], places: readonly number[]): number[] | undefined {
  const texts = places.map((place) => fields[place] ?? "");
  if (texts.some((text) => !DECIMAL.test(text))) {
    return undefined;
  }
  return texts.map(Number);
}

/** What the fields after the command say, once its state is known to be live. */
function liveFact(
  identity: { readonly pid: number; readonly command: string; readonly run: RunState },
  fields: readonly string[],
): Read<ProcessFact> {
  const start: ProcessStart | undefined = parseProcessStart(fields[START] ?? "");
  const numbers = numbersAt(fields, [PARENT, GROUP, TERMINAL, FOREGROUND_GROUP, USER_TICKS, SYSTEM_TICKS]);
  if (start === undefined || numbers === undefined) {
    return unreadable("its stat line's fields are not the numbers proc(5) gives");
  }
  const [parent = 0, group = 0, terminal = 0, foregroundGroup = 0, userTicks = 0, systemTicks = 0] = numbers;
  return {
    kind: "known",
    value: {
      ...identity,
      start,
      parent,
      group,
      terminal: unsignedDevice(terminal),
      // proc(5) writes -1 for a process with no terminal.
      foregroundGroup: Math.max(foregroundGroup, 0),
      // Clock ticks; Linux's user clock is 100 Hz, the contract's unit 10 ms.
      cpuTicks: userTicks + systemTicks,
    },
  };
}

/** The fields a stat line writes after its command, its state first, and the command, or why it writes none. */
function fieldsOf(line: string): Read<{ readonly command: string; readonly fields: readonly string[] }> {
  if (!line.endsWith("\n")) {
    return unreadable(`its stat line is longer than ${MAX_STAT_BYTES} bytes, or cut short`);
  }
  const open = line.indexOf("(");
  const close = line.lastIndexOf(") ");
  if (open < 0 || close < open) {
    return unreadable("its stat line names no command");
  }
  const fields = line
    .slice(close + 2)
    .trim()
    .split(WHITESPACE);
  if (!RUN_STATES.has(fields[0] ?? "")) {
    return unreadable(`its state ${JSON.stringify(fields[0])} is not one proc(5) names`);
  }
  return { kind: "known", value: { command: line.slice(open + 1, close), fields } };
}

/** The fact a stat line writes for `pid`, or why it writes none. */
function factOf(pid: number, line: string): Read<ProcessFact> {
  const read = fieldsOf(line);
  if (read.kind !== "known") {
    return read;
  }
  const { command, fields } = read.value;
  const run = RUN_STATES.get(fields[0] ?? "");
  if (run === undefined || run === "gone") {
    return { kind: "absent" };
  }
  return liveFact({ pid, command, run }, fields);
}

/**
 * The start a stat line writes for a process that has exited and is left unreaped, every thread of it ended: state
 * `Z` and one thread. A `Z` row with more threads is a process whose first thread exited while another runs, which is
 * alive, so it is absent here, as a live row is.
 */
function exitedOf(line: string): Read<ProcessStart> {
  const read = fieldsOf(line);
  if (read.kind !== "known") {
    return read;
  }
  const { fields } = read.value;
  if (fields[0] !== ZOMBIE) {
    return { kind: "absent" };
  }
  const [threads] = numbersAt(fields, [THREADS]) ?? [];
  const start = parseProcessStart(fields[START] ?? "");
  if (threads === undefined || start === undefined) {
    return unreadable("its stat line's fields are not the numbers proc(5) gives");
  }
  if (threads !== LAST_THREAD) {
    return { kind: "absent" };
  }
  return { kind: "known", value: start };
}

/** The ticks of user and system CPU time a stat line names, or undefined when it names none. */
function ticksOf(line: string): { readonly user: number; readonly system: number } | undefined {
  const fields = line
    .slice(line.lastIndexOf(") ") + 2)
    .trim()
    .split(WHITESPACE);
  const [user, system] = numbersAt(fields, [USER_TICKS, SYSTEM_TICKS]) ?? [];
  if (user === undefined || system === undefined) {
    return undefined;
  }
  return { user, system };
}

export { exitedOf, factOf, MAX_STAT_BYTES, ticksOf, USEC_PER_TICK };
