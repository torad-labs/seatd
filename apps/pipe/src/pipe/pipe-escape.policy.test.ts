import { describe, expect, test } from "bun:test";
import {
  busSocketPathsOf,
  escapeArgvOf,
  hasNoNewPrivs,
  hasUnverifiableBusAddress,
} from "./pipe-escape.policy.ts";

/*
 * The no-new-privileges escape's pure half but the hand-off (37-splice-bundled-seatd.md section 6.2): reading
 * the bit out of `/proc/self/status`, reading the user bus an environment names, and building the `systemd-run`
 * argv so a value, most of all a key, is never a word. The hand-off's own half is tested beside it.
 */

const LAUNCHER_PID = 4321;
const STATUS_HEAD = `Name:\tseatd-pipe\nPid:\t${LAUNCHER_PID}\n`;
const HANDOFF_DIR = "/run/user/1000/seatd-pipe-escape-a1B2c3";

type EnvEntry = readonly [string, string | undefined];

function envOf(entries: readonly EnvEntry[]): Readonly<Record<string, string | undefined>> {
  return Object.fromEntries(entries);
}

function statusWith(line: string): string {
  return `${STATUS_HEAD}${line}\nSeccomp:\t0\n`;
}

test("only the whole value 1 in the NoNewPrivs field sets the bit", () => {
  const lines = [
    "Seccomp:\t1",
    "NoNewPrivs:",
    "NoNewPrivs:\tyes",
    "NoNewPrivs:\t0",
    "NoNewPrivs:\t1",
    "NoNewPrivs:\t10",
    "NoNewPrivs:\t1x",
    "NoNewPrivs: 1",
    "NoNewPrivs:\t  1  ",
  ];
  expect(lines.filter((line) => hasNoNewPrivs(statusWith(line)))).toEqual([
    "NoNewPrivs:\t1",
    "NoNewPrivs: 1",
    "NoNewPrivs:\t  1  ",
  ]);
  expect(hasNoNewPrivs("")).toBe(false);
});

describe("the user bus an environment names", () => {
  test("decoded file addresses precede runtime sockets, without repeating the session bus", () => {
    const paths = [
      `unix:path=/tmp/${encodeURIComponent("café bus")}`,
      "unix:path=/run/user/1000/bus,guid=abc",
    ];
    const env = envOf([
      ["DBUS_SESSION_BUS_ADDRESS", paths.join(";")],
      ["XDG_RUNTIME_DIR", "/run/user/1000/"],
    ]);
    expect(busSocketPathsOf(env)).toEqual([
      "/tmp/café bus",
      "/run/user/1000/bus",
      "/run/user/1000/systemd/private",
    ]);
    expect(hasUnverifiableBusAddress(env)).toBe(false);
    expect(busSocketPathsOf(envOf([["XDG_RUNTIME_DIR", "/run/user/1000/"]]))).toEqual([
      "/run/user/1000/bus",
      "/run/user/1000/systemd/private",
    ]);
  });

  test("non-file addresses stay unverifiable even alongside a usable socket", () => {
    const abstract = "unix:abstract=/tmp/dbus-x";
    const tcp = "nonce-tcp:host=127.0.0.1,port=42,noncefile=/tmp/n";
    const mixed = envOf([["DBUS_SESSION_BUS_ADDRESS", `${abstract};unix:path=/tmp/a%20bus,guid=abc`]]);
    expect(busSocketPathsOf(mixed)).toEqual(["/tmp/a bus"]);
    expect(hasUnverifiableBusAddress(mixed)).toBe(true);
    expect(hasUnverifiableBusAddress(envOf([["DBUS_SESSION_BUS_ADDRESS", tcp]]))).toBe(true);
    expect(busSocketPathsOf(envOf([["DBUS_SESSION_BUS_ADDRESS", abstract]]))).toEqual([]);
    expect(busSocketPathsOf(envOf([]))).toEqual([]);
    expect(hasUnverifiableBusAddress(envOf([]))).toBe(false);
  });
});

describe("the systemd-run argv", () => {
  test("gives the executable word exactly as it stands, since systemd runs that word as the path", () => {
    const oddSelf = escapeArgvOf({
      systemdRun: "systemd-run",
      unit: "seatd-pipe-1",
      handoffDir: HANDOFF_DIR,
      self: { path: "/home/user/bun$local/bin/bun", leadingArgs: ["/src/$main.ts"] },
      args: ["--agy", "pay $now"],
    });
    const separator = oddSelf.indexOf("--");
    expect(oddSelf.slice(separator + 1).join(" ")).toBe(
      "/home/user/bun$local/bin/bun /src/$$main.ts --agy pay $$now",
    );
  });
});
