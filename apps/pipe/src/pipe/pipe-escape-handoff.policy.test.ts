import { describe, expect, test } from "bun:test";
import type { Read } from "@seatd/host/process-facts.port";
import type { ExactProcess } from "@seatd/host/process-signals.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { ESCAPE_MARKER } from "./pipe-escape.policy.ts";
import {
  droppedEnvNamesOf,
  forwardedEnvNamesOf,
  handoffDirPrefixOf,
  handoffTextOf,
  type ReadyRead,
  readyFileOf,
  readyPidOf,
  readyRunOf,
  readyStartFileOf,
  restoredEnvOf,
} from "./pipe-escape-handoff.policy.ts";

/*
 * The hand-off between the escape's two runs (37-splice-bundled-seatd.md section 6.2): which environment names
 * cross into the user manager's service, the text they cross as, where their folder sits, what the run inside
 * puts back, and what that run drops so the hand-off is the whole of its environment but the manager's own.
 */

const READY_PID = 4321;
const PADDED_PID = 77;

type EnvEntry = readonly [string, string | undefined];

function envOf(entries: readonly EnvEntry[]): Readonly<Record<string, string | undefined>> {
  return Object.fromEntries(entries);
}

test("only distinct shell identifiers cross; restoring drops stale names but preserves the manager's", () => {
  const invalid = ["BASH_FUNC_x%%", "9BAD", "HAS-DASH", "HAS SPACE", "_", ""];
  const managerNames =
    "INVOCATION_ID JOURNAL_STREAM NOTIFY_SOCKET MANAGERPID MANAGERPIDFDID SYSTEMD_EXEC_PID MAINPID LISTEN_PID LISTEN_FDS LISTEN_FDNAMES WATCHDOG_PID WATCHDOG_USEC MEMORY_PRESSURE_WATCH MEMORY_PRESSURE_WRITE MONITOR_PID".split(
      " ",
    );
  const names = ["PATH", ...invalid, "ANTHROPIC_AUTH_TOKEN", "PATH", ...managerNames, ESCAPE_MARKER, "_OK9"];
  expect(forwardedEnvNamesOf(names)).toEqual(["PATH", "ANTHROPIC_AUTH_TOKEN", "_OK9"]);
  const env = envOf(names.map((name) => [name, `value of ${name}`]));
  const restored = restoredEnvOf(handoffTextOf(env));
  expect(restored).toEqual(
    Object.fromEntries(["PATH", "ANTHROPIC_AUTH_TOKEN", "_OK9"].map((name) => [name, `value of ${name}`])),
  );
  expect(droppedEnvNamesOf(managerNames, {})).toEqual([]);
  const present = ["PATH", "DOTENV_ONLY", ...managerNames, ESCAPE_MARKER, "BUN_OPTIONS"];
  expect(droppedEnvNamesOf(present, restored)).toEqual(["DOTENV_ONLY", "BUN_OPTIONS"]);
  expect(droppedEnvNamesOf([], restored)).toEqual([]);
});

describe("the hand-off folder", () => {
  test("is made in the runtime folder when there is one, else the temp folder, else /tmp", () => {
    const prefix = "seatd-pipe-escape-";
    expect(handoffDirPrefixOf(envOf([["XDG_RUNTIME_DIR", "/run/user/1000/"]]))).toBe(
      `/run/user/1000/${prefix}`,
    );
    expect(handoffDirPrefixOf(envOf([["TMPDIR", "/var/tmp"]]))).toBe(`/var/tmp/${prefix}`);
    expect(handoffDirPrefixOf(envOf([]))).toBe(`/tmp/${prefix}`);
  });
});

describe("the hand-off file's text", () => {
  test("reads nothing out of a text that is not a record of strings", () => {
    expect(restoredEnvOf(undefined)).toEqual({});
    expect(restoredEnvOf("not json")).toEqual({});
    expect(restoredEnvOf('["PATH"]')).toEqual({});
    const withMarker = `{"${ESCAPE_MARKER}":"/elsewhere","PATH":7,"HOME":"/home/user"}`;
    expect(restoredEnvOf(withMarker)).toEqual(Object.fromEntries([["HOME", "/home/user"]]));
  });
});

test("a ready file identifies only positive whole pids, allowing surrounding whitespace", () => {
  expect(readyPidOf(`\t ${PADDED_PID} \n`)).toBe(PADDED_PID);
  expect(readyPidOf(`${READY_PID}\n`)).toBe(READY_PID);
  // A damaged file must not turn a valid pid prefix into a signal target.
  const prefixes = Array.from(String(READY_PID), (_, at) => String(READY_PID).slice(0, at + 1));
  const damaged = prefixes.flatMap((pid) => [`-${pid}`, `${pid}.5`, `${pid}x`]);
  expect(["", "0", ...damaged].filter((line) => readyPidOf(line) !== undefined)).toEqual([]);
  expect(readyPidOf(undefined)).toBeUndefined();
});

/** One life of `pid`, by the start written as `text`. */
function lifeNamed(pid: number, text: string): ExactProcess {
  const start = parseProcessStart(text);
  if (start === undefined) {
    throw new Error(`${text} is no start`);
  }
  return { pid, start };
}

describe("the run a ready file names, with the start beside it or without", () => {
  const readyPath = readyFileOf("/run/user/1000/seatd-pipe-escape-a1B2c3");
  const read = (files: Readonly<Record<string, string>>, life: Read<ExactProcess>): ReadyRead => ({
    readyText: files[readyPath],
    startTextOf: (pid: number): string | undefined => files[readyStartFileOf(readyPath, pid)],
    lifeOf: (): Read<ExactProcess> => life,
  });
  const running: Read<ExactProcess> = { kind: "known", value: lifeNamed(READY_PID, "9002") };
  const startFile = readyStartFileOf(readyPath, READY_PID);

  test.each([
    [
      "the start written beside it",
      { [readyPath]: `${READY_PID}\n`, [startFile]: "9001\n" },
      running,
      "9001",
    ],
    [
      "no start beside it, an earlier build's: the life the pid names now",
      { [readyPath]: `${READY_PID}\n` },
      running,
      "9002",
    ],
    [
      "a start written for another pid: the life the pid names now",
      { [readyPath]: `${READY_PID}\n`, [readyStartFileOf(readyPath, PADDED_PID)]: "9001\n" },
      running,
      "9002",
    ],
    [
      "no start beside it, and no process has the pid: the pid alone",
      { [readyPath]: `${READY_PID}\n` },
      { kind: "absent" },
      undefined,
    ],
    [
      "no start beside it, and the host will not say: the pid alone",
      { [readyPath]: `${READY_PID}\n` },
      { kind: "unreadable", reason: "test" },
      undefined,
    ],
    [
      "a start that is not one: the pid alone",
      { [readyPath]: `${READY_PID}\n`, [startFile]: "09\n" },
      running,
      undefined,
    ],
  ] as const)("reads %s", (_case, files, life, start) => {
    const run = readyRunOf(read(files, life));
    expect(run?.pid).toBe(READY_PID);
    expect<string | undefined>(run?.start).toBe(start);
  });

  test("a ready file that names no pid names no run", () => {
    expect(readyRunOf(read({ [readyPath]: "0\n" }, running))).toBeUndefined();
    expect(readyRunOf(read({}, running))).toBeUndefined();
  });
});
