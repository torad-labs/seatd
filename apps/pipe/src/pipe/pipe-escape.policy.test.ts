import { describe, expect, test } from "bun:test";
import {
  busSocketPathsOf,
  ESCAPE_MARKER,
  escapeArgvOf,
  escapeEnvOf,
  hasNoNewPrivs,
  hasUnverifiableBusAddress,
  unitNameOf,
} from "./pipe-escape.policy.ts";

/*
 * The no-new-privileges escape's pure half but the hand-off (37-splice-bundled-seatd.md section 6.2): reading
 * the bit out of `/proc/self/status`, reading the user bus an environment names, and building the `systemd-run`
 * argv so a value, most of all a key, is never a word. The hand-off's own half is tested beside it.
 */

const LAUNCHER_PID = 4321;
/** The words before the first `-E`: `systemd-run` and its nine options. */
const OPTION_WORDS = 10;
const STATUS_HEAD = `Name:\tseatd-pipe\nPid:\t${LAUNCHER_PID}\n`;
const HANDOFF_DIR = "/run/user/1000/seatd-pipe-escape-a1B2c3";

type EnvEntry = readonly [string, string | undefined];

function envOf(entries: readonly EnvEntry[]): Readonly<Record<string, string | undefined>> {
  return Object.fromEntries(entries);
}

function definedEnvOf(entries: readonly (readonly [string, string])[]): Record<string, string> {
  return Object.fromEntries(entries);
}

function statusWith(line: string): string {
  return `${STATUS_HEAD}${line}\nSeccomp:\t0\n`;
}

describe("the NoNewPrivs bit in a status text", () => {
  test("is set only by a `1`, under spaces or tabs", () => {
    expect(hasNoNewPrivs(statusWith("NoNewPrivs:\t1"))).toBe(true);
    expect(hasNoNewPrivs(statusWith("NoNewPrivs: 1"))).toBe(true);
    expect(hasNoNewPrivs(statusWith("NoNewPrivs:\t  1  "))).toBe(true);
    expect(hasNoNewPrivs("")).toBe(false);
  });

  test.each([
    ["a zero", "NoNewPrivs:\t0"],
    ["a missing line", "Seccomp:\t0"],
    ["an empty value", "NoNewPrivs:"],
    ["a word", "NoNewPrivs:\tyes"],
    ["a longer number", "NoNewPrivs:\t10"],
    ["a number with a tail", "NoNewPrivs:\t1x"],
  ])("is not set by %s", (_case, line) => {
    expect(hasNoNewPrivs(statusWith(line))).toBe(false);
  });
});

describe("the user bus an environment names", () => {
  test("reads the path out of a unix bus address and the runtime folder's sockets", () => {
    const env = envOf([
      ["DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus,guid=abc"],
      ["XDG_RUNTIME_DIR", "/run/user/1000"],
    ]);
    expect(busSocketPathsOf(env)).toEqual(["/run/user/1000/bus", "/run/user/1000/systemd/private"]);
  });

  test("finds a path in a later address, an escaped path read as UTF-8, and none in an abstract one", () => {
    const later = envOf([
      ["DBUS_SESSION_BUS_ADDRESS", "unix:abstract=/tmp/dbus-x;unix:path=/tmp/a%20bus,guid=abc"],
    ]);
    expect(busSocketPathsOf(later)).toEqual(["/tmp/a bus"]);
    const utf8 = envOf([["DBUS_SESSION_BUS_ADDRESS", "unix:path=/tmp/caf%C3%A9/bus,guid=abc"]]);
    expect(busSocketPathsOf(utf8)).toEqual(["/tmp/café/bus"]);
    const abstract = envOf([["DBUS_SESSION_BUS_ADDRESS", "unix:abstract=/tmp/dbus-x"]]);
    expect(busSocketPathsOf(abstract)).toEqual([]);
    expect(busSocketPathsOf(envOf([]))).toEqual([]);
    const runtime = envOf([["XDG_RUNTIME_DIR", "/run/user/1000/"]]);
    expect(busSocketPathsOf(runtime)).toEqual(["/run/user/1000/bus", "/run/user/1000/systemd/private"]);
  });

  test.each([
    ["an abstract socket", "unix:abstract=/tmp/dbus-x", true],
    ["a nonce-tcp address", "nonce-tcp:host=127.0.0.1,port=42,noncefile=/tmp/n", true],
    ["a named path", "unix:path=/run/user/1000/bus,guid=abc", false],
  ])("calls %s unverifiable: %s", (_case, address, expected) => {
    expect(hasUnverifiableBusAddress(envOf([["DBUS_SESSION_BUS_ADDRESS", address]]))).toBe(expected);
    expect(hasUnverifiableBusAddress(envOf([]))).toBe(false);
  });
});

const ESCAPE_ARGV = escapeArgvOf({
  systemdRun: "/usr/bin/systemd-run",
  unit: unitNameOf(LAUNCHER_PID),
  handoffDir: HANDOFF_DIR,
  self: { path: `/proc/${LAUNCHER_PID}/exe`, leadingArgs: [] },
  args: ["--program", "desktop", "/opt/claude", "--model=$ecret", "pay-$$-now"],
});

describe("the systemd-run argv", () => {
  test("runs the program again as a piped user service, setting only the marker to the hand-off folder", () => {
    expect(ESCAPE_ARGV.slice(0, OPTION_WORDS).join(" ")).toBe(
      `/usr/bin/systemd-run --user --pipe --wait --quiet --collect --same-dir --service-type=exec --slice=app-seatd.slice --unit=seatd-pipe-${LAUNCHER_PID}`,
    );
    const separator = ESCAPE_ARGV.indexOf("--");
    expect(ESCAPE_ARGV.slice(OPTION_WORDS, separator)).toEqual(["-E", `${ESCAPE_MARKER}=${HANDOFF_DIR}`]);
  });

  test("doubles every `$` after the executable, so systemd expands nothing in the program's own words", () => {
    const separator = ESCAPE_ARGV.indexOf("--");
    expect(ESCAPE_ARGV.slice(separator + 1).join(" ")).toBe(
      `/proc/${LAUNCHER_PID}/exe --program desktop /opt/claude --model=$$ecret pay-$$$$-now`,
    );
  });

  test("gives the executable word exactly as it stands, since systemd runs that word as the path", () => {
    const oddSelf = escapeArgvOf({
      systemdRun: "systemd-run",
      unit: "seatd-pipe-1",
      handoffDir: HANDOFF_DIR,
      self: { path: "/home/user/bun$local/bin/bun", leadingArgs: ["/src/$main.ts"] },
      args: ["--acp", "pay $now"],
    });
    const separator = oddSelf.indexOf("--");
    expect(oddSelf.slice(separator + 1).join(" ")).toBe(
      "/home/user/bun$local/bin/bun /src/$$main.ts --acp pay $$now",
    );
  });
});

describe("the environment systemd-run itself is started with", () => {
  test("keeps every set value, drops the unset, and adds the marker as the hand-off folder", () => {
    const env = envOf([
      ["PATH", "/usr/bin"],
      ["GONE", undefined],
      ["SECRET_KEY", "a key value"],
    ]);
    const expected = definedEnvOf([
      ["PATH", "/usr/bin"],
      ["SECRET_KEY", "a key value"],
      [ESCAPE_MARKER, HANDOFF_DIR],
    ]);
    expect(escapeEnvOf(env, HANDOFF_DIR)).toEqual(expected);
    const withProto = escapeEnvOf(envOf([["__proto__", "kept"]]), HANDOFF_DIR);
    expect(Object.hasOwn(withProto, "__proto__")).toBe(true);
    expect(withProto).toEqual(
      definedEnvOf([
        ["__proto__", "kept"],
        [ESCAPE_MARKER, HANDOFF_DIR],
      ]),
    );
  });
});
