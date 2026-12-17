import { describe, expect, test } from "bun:test";
import type { Read } from "@seatd/host/process-facts.port";
import type { ExactProcess } from "@seatd/host/process-signals.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { GENERATOR_SEED, generatedEnvOf, ROUND_COUNT, seeded } from "./_pipe-escape-generated.ts";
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
const READY_PID = 4321;
const PADDED_PID = 77;
const SHELL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;

type EnvEntry = readonly [string, string | undefined];

function envOf(entries: readonly EnvEntry[]): Readonly<Record<string, string | undefined>> {
  return Object.fromEntries(entries);
}

function definedEnvOf(entries: readonly (readonly [string, string])[]): Record<string, string> {
  return Object.fromEntries(entries);
}

describe("the environment names forwarded into the service", () => {
  test("keep ordinary names, once each, in order", () => {
    const kept = forwardedEnvNamesOf(["PATH", "ANTHROPIC_AUTH_TOKEN", "PATH", "_OK9"]);
    expect(kept.join(" ")).toBe("PATH ANTHROPIC_AUTH_TOKEN _OK9");
  });

  test("leave behind names that are not shell identifiers and the lone underscore", () => {
    expect(forwardedEnvNamesOf(["BASH_FUNC_x%%", "9BAD", "HAS-DASH", "HAS SPACE", "_", ""])).toEqual([]);
  });

  test("leave behind the names the manager sets for each unit it starts", () => {
    const managerNames =
      "INVOCATION_ID JOURNAL_STREAM NOTIFY_SOCKET MANAGERPID MANAGERPIDFDID SYSTEMD_EXEC_PID MAINPID LISTEN_PID LISTEN_FDS LISTEN_FDNAMES WATCHDOG_PID WATCHDOG_USEC MEMORY_PRESSURE_WATCH MEMORY_PRESSURE_WRITE MONITOR_PID".split(
        " ",
      );
    expect(forwardedEnvNamesOf([...managerNames, ESCAPE_MARKER, "HOME"])).toEqual(["HOME"]);
  });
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

  test("holds the environment's file and the ready file under one folder", () => {
    expect(handoffFileOf(HANDOFF_DIR)).toBe(`${HANDOFF_DIR}/env.json`);
    expect(readyFileOf(HANDOFF_DIR)).toBe(`${HANDOFF_DIR}/ready`);
  });
});

describe("the hand-off file's text", () => {
  test("carries the forwarded pairs alone, and reading them back gives them again", () => {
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
    expect(restoredEnvOf(handoffTextOf(env))).toEqual(expected);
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

describe("the ready file's pid, as every build reads it", () => {
  test.each([
    ["a pid with its newline", `${READY_PID}\n`, READY_PID],
    ["a padded pid", ` ${PADDED_PID} `, PADDED_PID],
    ["an empty file", "", undefined],
    ["no file", undefined, undefined],
    ["zero", "0", undefined],
    ["a negative", "-3", undefined],
    ["a pid with a tail", "12x", undefined],
    ["a fraction", "1.5", undefined],
  ])("reads %s as %s", (_case, text, expected) => {
    expect(readyPidOf(text)).toBe(expected);
  });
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

describe("what the run inside drops", () => {
  test("is everything the hand-off does not carry, short of the manager's own names", () => {
    const present = ["PATH", "DOTENV_ONLY", "INVOCATION_ID", "LISTEN_FDS", ESCAPE_MARKER, "BUN_OPTIONS"];
    const restored = definedEnvOf([
      ["PATH", "/usr/bin"],
      ["SECRET_KEY", "a key value"],
    ]);
    expect(droppedEnvNamesOf(present, restored)).toEqual(["DOTENV_ONLY", "BUN_OPTIONS"]);
    expect(droppedEnvNamesOf([], restored)).toEqual([]);
  });
});

function forwardedSubsetOf(env: Record<string, string>): Record<string, string> {
  const entries: [string, string][] = [];
  for (const name of forwardedEnvNamesOf(Object.keys(env))) {
    entries.push([name, env[name] ?? ""]);
  }
  return Object.fromEntries(entries);
}

describe("the hand-off over generated environments", () => {
  test("gives back exactly the forwarded pairs, awkward values and names and all", () => {
    const next = seeded(GENERATOR_SEED);
    for (let round = 0; round < ROUND_COUNT; round += 1) {
      const { env } = generatedEnvOf(next, round);
      const restored = restoredEnvOf(handoffTextOf(env));
      expect(restored).toEqual(forwardedSubsetOf(env));
      expect(Object.keys(restored).every((name) => SHELL_IDENTIFIER.test(name))).toBe(true);
      expect(Object.hasOwn(restored, "A=B")).toBe(false);
      expect(Object.hasOwn(restored, "__proto__")).toBe(true);
    }
  });
});
