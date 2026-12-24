import { describe, expect, test } from "bun:test";
import type { Read } from "@seatd/host/process-facts.port";
import type { ExactProcess } from "@seatd/host/process-signals.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { ESCAPE_MARKER } from "./pipe-escape.policy.ts";
import {
  droppedEnvNamesOf,
  forwardedEnvNamesOf,
  handoffDirPrefixOf,
  handoffFileOf,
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

const HANDOFF_DIR = "/run/user/1000/seatd-pipe-escape-a1B2c3";
const MANAGER_NAMES =
  "INVOCATION_ID JOURNAL_STREAM NOTIFY_SOCKET MANAGERPID MANAGERPIDFDID SYSTEMD_EXEC_PID MAINPID LISTEN_PID LISTEN_FDS LISTEN_FDNAMES WATCHDOG_PID WATCHDOG_USEC MEMORY_PRESSURE_WATCH MEMORY_PRESSURE_WRITE MONITOR_PID".split(
    " ",
  );
const READY_PID = 4321;
const PADDED_PID = 77;

type EnvEntry = readonly [string, string | undefined];

function envOf(entries: readonly EnvEntry[]): Readonly<Record<string, string | undefined>> {
  return Object.fromEntries(entries);
}

function definedEnvOf(entries: readonly (readonly [string, string])[]): Record<string, string> {
  return Object.fromEntries(entries);
}
test("forward only unique shell identifiers in order, excluding the marker and manager-owned names", () => {
  const kept = forwardedEnvNamesOf(["PATH", "ANTHROPIC_AUTH_TOKEN", "PATH", "_OK9"]);
  expect(kept.join(" ")).toBe("PATH ANTHROPIC_AUTH_TOKEN _OK9");
  expect(forwardedEnvNamesOf(["BASH_FUNC_x%%", "9BAD", "HAS-DASH", "HAS SPACE", "_", ""])).toEqual([]);
  expect(forwardedEnvNamesOf([...MANAGER_NAMES, ESCAPE_MARKER, "HOME"])).toEqual(["HOME"]);
});

test("the hand-off's environment and ready files share the runtime folder, falling back to TMPDIR and /tmp", () => {
  const prefix = "seatd-pipe-escape-";
  const runtime = handoffDirPrefixOf(envOf([["XDG_RUNTIME_DIR", "/run/user/1000/"]]));
  expect(runtime).toBe(`/run/user/1000/${prefix}`);
  expect(handoffDirPrefixOf(envOf([["TMPDIR", "/var/tmp"]]))).toBe(`/var/tmp/${prefix}`);
  expect(handoffDirPrefixOf(envOf([]))).toBe(`/tmp/${prefix}`);
  const handoff = `${runtime}a1B2c3`;
  expect(handoffFileOf(handoff)).toBe(`${HANDOFF_DIR}/env.json`);
  expect(readyFileOf(handoff)).toBe(`${HANDOFF_DIR}/ready`);
});

describe("the hand-off file's text", () => {
  test("the restored environment replaces stale names in the service but not the manager's own names", () => {
    const env = envOf([
      ["PATH", "/usr/bin"],
      ["SECRET_KEY", "a key value"],
      ["GONE", undefined],
      ["LISTEN_FDS", "2"],
      ["A=B", "not a name"],
    ]);
    const expected = definedEnvOf([
      ["PATH", "/usr/bin"],
      ["SECRET_KEY", "a key value"],
    ]);
    const restored = restoredEnvOf(handoffTextOf(env));
    expect(restored).toEqual(expected);
    const present = ["PATH", "DOTENV_ONLY", ...MANAGER_NAMES, ESCAPE_MARKER, "BUN_OPTIONS"];
    expect(droppedEnvNamesOf(present, restored)).toEqual(["DOTENV_ONLY", "BUN_OPTIONS"]);
    expect(droppedEnvNamesOf([], restored)).toEqual([]);
  });

  test("reads nothing out of a text that is not a record of strings", () => {
    expect(restoredEnvOf(undefined)).toEqual({});
    expect(restoredEnvOf("not json")).toEqual({});
    expect(restoredEnvOf('["PATH"]')).toEqual({});
    expect(restoredEnvOf('{"PATH":7,"HOME":"/home/user"}')).toEqual(definedEnvOf([["HOME", "/home/user"]]));
    const withMarker = `{"${ESCAPE_MARKER}":"/elsewhere","HOME":"/home/user"}`;
    expect(restoredEnvOf(withMarker)).toEqual(definedEnvOf([["HOME", "/home/user"]]));
  });
});
test("only a positive integer in the ready file can identify the run", () => {
  for (const [name, text, expected] of [
    ["a pid with its newline", `${READY_PID}\n`, READY_PID],
    ["a padded pid", `\t ${PADDED_PID} \n`, PADDED_PID],
    ["an empty file", "", undefined],
    ["no file", undefined, undefined],
    ["zero", "0", undefined],
    ["zero with a newline", "0\n", undefined],
    ["a negative", "-3", undefined],
    ["a pid with a tail", "12x", undefined],
    ["a fraction", "1.5", undefined],
  ] as const) {
    expect(readyPidOf(text), name).toBe(expected);
    const ready = readyRunOf({
      readyText: text,
      startTextOf: () => undefined,
      lifeOf: () => ({ kind: "absent" }),
    });
    expect(ready?.pid, name).toBe(expected);
    expect(ready === undefined, name).toBe(expected === undefined);
  }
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
  const readyPath = `${HANDOFF_DIR}/ready`;
  const read = (files: Readonly<Record<string, string>>, life: Read<ExactProcess>): ReadyRead => ({
    readyText: files[readyPath],
    startTextOf: (pid: number): string | undefined => files[readyStartFileOf(readyPath, pid)],
    lifeOf: (): Read<ExactProcess> => life,
  });
  const running: Read<ExactProcess> = { kind: "known", value: lifeNamed(READY_PID, "9002") };
  const startFile = readyStartFileOf(readyPath, READY_PID);
  test("the matching start file identifies the run; only a missing one permits a lookup by pid", () => {
    for (const [name, files, life, start] of [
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
    ] as const) {
      const run = readyRunOf(read(files, life));
      expect(run?.pid, name).toBe(READY_PID);
      expect<string | undefined>(run?.start, name).toBe(start);
    }
  });
});
