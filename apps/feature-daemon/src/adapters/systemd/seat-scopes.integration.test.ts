import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  CHOOM_ARGUMENT_COUNT,
  CHOOM_OPTION_COUNT,
  LIMITS,
  NO_USER_BUS,
  newScopes,
  prepared,
  scopeArguments,
  scopeNamed,
  seatNamed,
  TEST_ROOT,
} from "./_seat-scopes-fixtures.ts";
import { canStartRealScopes, installScript, SCAN_TIMEOUT_MS, scratchFolders } from "./_seat-scopes-host.ts";

/** A seat's slug is cut at this many characters. */
const SLUG_LIMIT = 32;
/** A name that runs past the cut: the letters before it, a space, then more letters after it. */
const LETTERS_PAST_THE_CUT = 20;
const NAME_PAST_THE_CUT = `${"a".repeat(SLUG_LIMIT - 1)} ${"b".repeat(LETTERS_PAST_THE_CUT)}`;

const SHORT_SCAN_TIMEOUT_MS = 1000;

// Starting a process took seconds at a load near 145, past Bun's default 5 s for a test that starts several.
// `bun run check` gives every test 30 s. Run on its own, a file keeps Bun's 5 s unless it sets a limit, so this one
// gives every test and hook here, each of which builds, runs or removes stand-ins, the check's 30 s.
const STARTS_PROCESSES_TIMEOUT_MS = 30_000;

const NAME_END = `[0-9a-f]{8}_${TEST_ROOT.tag}\\.scope$`;
const NAMED_FOR_SEAT = new RegExp(`^seatd-spawn-eli-7-prime-${NAME_END}`, "u");
const NAMED_WITHOUT_SLUG = new RegExp(`^seatd-spawn-${NAME_END}`, "u");
const SYSTEMD_RUN_PATH = /^\/.*\/systemd-run$/u;
const CHOOM_PATH = /^\/.*\/choom$/u;

setDefaultTimeout(STARTS_PROCESSES_TIMEOUT_MS);

/** The stand-in folders this file makes, which afterAll removes. */
const scratch = scratchFolders();

// `prepare` needs no systemd, only programs to find, so it runs on every host. Each folder is built once:
// toolsFolder holds systemd-run, a systemctl that answers and choom, withoutChoom the first two, withoutSystemdRun
// the systemctl alone, and withoutUserManager systemd-run and a systemctl that fails.
let toolsFolder = "";
let withoutChoom = "";
let withoutSystemdRun = "";
let withoutUserManager = "";
beforeAll(async () => {
  const folders = [
    scratch.folderWith(["systemd-run", "true"], ["systemctl", "true"], ["choom", "true"]),
    scratch.folderWith(["systemd-run", "true"], ["systemctl", "true"]),
    scratch.folderWith(["systemctl", "true"]),
    scratch.folderWith(["systemd-run", "true"], ["systemctl", "false"]),
  ] as const;
  // Every build ends before the hook does, so afterAll removes every folder made, then the first failure throws.
  await Promise.allSettled(folders);
  [toolsFolder, withoutChoom, withoutSystemdRun, withoutUserManager] = await Promise.all(folders);
});
afterAll(scratch.removeAll);

function hostScopes(): ReturnType<typeof newScopes> {
  return newScopes({ binaryDirectories: [toolsFolder] });
}

describe("systemd seat scopes: prepare names the scope", () => {
  test("relaunches share a sanitized slug of at most 32 characters, if any, but never the random suffix", () => {
    const { scopes } = hostScopes();
    for (const [name, pattern] of [
      ["Eli_7 Prime!", NAMED_FOR_SEAT],
      [NAME_PAST_THE_CUT, new RegExp(`^seatd-spawn-${"a".repeat(SLUG_LIMIT - 1)}-${NAME_END}`, "u")],
      ["!!! ???", NAMED_WITHOUT_SLUG],
    ] as const) {
      const seat = seatNamed(name);
      const first = prepared(scopes, seat).scope;
      const next = prepared(scopes, seat).scope;
      expect(first, name).toMatch(pattern);
      expect(next, name).toMatch(pattern);
      expect(next, name).not.toBe(first);
    }
  });
});

test("isolated launches strip the bus with the configured env or its absolute fallback", async () => {
  const folder = await scratch.folderWithRealPrograms("env");
  const { scopes } = newScopes({ binaryDirectories: [toolsFolder, folder] });
  const launch = prepared(scopes, seatNamed("isolated"));
  const busNames = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];
  const unset = [...busNames.flatMap((name) => ["-u", name]), "--"];
  expect(launch.isolatedPrefix?.("/bin/cat")).toEqual([...launch.argvPrefix, `${folder}/env`, ...unset]);
  const fallback = prepared(hostScopes().scopes, seatNamed("fallback"));
  const expected = [...fallback.argvPrefix, "/usr/bin/env", ...unset];
  expect(fallback.isolatedPrefix?.("/bin/cat")).toEqual(expected);

  const executable = `${folder}/program=literal`;
  await installScript(
    executable,
    '#!/bin/sh\ntest -z "$XDG_RUNTIME_DIR$DBUS_SESSION_BUS_ADDRESS" && test "$1" = "/bin/sh" && test "$2" = "arg=value"\n',
  );
  const wrapper = launch.isolatedPrefix?.(executable).slice(launch.argvPrefix.length) ?? [];
  const env = Object.fromEntries(busNames.map((name) => [name, "fixture"]));
  expect(await Bun.spawn({ cmd: [...wrapper, executable, "/bin/sh", "arg=value"], env }).exited).toBe(0);
});

describe("systemd seat scopes: prepare wraps the command", () => {
  test("a launch's custom limits cannot leak into the next scope's default wrapper", () => {
    const { scopes, lines } = hostScopes();
    const launch = scopes.prepare(seatNamed("custom-limits"), {
      ...LIMITS,
      tasksMax: 8192,
      cpuQuota: "1600%",
      oomScoreAdjust: 100,
      stopTimeoutSeconds: 30,
    });
    const properties = launch?.argvPrefix.map((argument) => argument.split("="));
    expect(properties).toContainEqual(["TasksMax", "8192"]);
    expect(properties).toContainEqual(["CPUQuota", "1600%"]);
    expect(properties).toContainEqual(["TimeoutStopSec", "30"]);
    expect(launch?.argvPrefix.slice(-CHOOM_OPTION_COUNT)).toEqual(["-n", "100", "--"]);
    const { scope, argvPrefix } = prepared(scopes, seatNamed("eli"));

    expect(argvPrefix[0]).toMatch(SYSTEMD_RUN_PATH);
    expect(argvPrefix.slice(1, -CHOOM_ARGUMENT_COUNT)).toEqual(scopeArguments(scope));
    expect(argvPrefix.at(-CHOOM_ARGUMENT_COUNT)).toMatch(CHOOM_PATH);
    expect(argvPrefix.slice(-CHOOM_OPTION_COUNT)).toEqual(["-n", "300", "--"]);
    expect(lines).toEqual([]);
  });

  test("without systemd-run a seat is refused unless uncapped seats are allowed; then only the launch itself warns", () => {
    const refusing = newScopes({ binaryDirectories: ["/nonexistent"] });
    expect(() => refusing.scopes.prepare(seatNamed("eli"), LIMITS)).toThrow(
      "(set SEATD_ALLOW_UNCAPPED=1 to override on Linux)",
    );

    // Neither choom nor a bus is needed, so nothing is said of them at the start.
    const { scopes, lines } = newScopes({
      binaryDirectories: [withoutSystemdRun],
      isUncappedAllowed: true,
      userBus: NO_USER_BUS,
    });
    expect(lines).toEqual([]);
    expect(scopes.prepare(seatNamed("eli"), LIMITS)).toBeUndefined();
    expect(lines).toMatchObject([{ level: "warn", message: expect.stringContaining("SECURITY WARNING") }]);
  });
});

describe("systemd seat scopes: prepare without choom", () => {
  test("warns only at startup, and leaves the scope and all caps intact without the OOM adjustment", () => {
    const { scopes, lines } = newScopes({ binaryDirectories: [withoutChoom], isUncappedAllowed: false });
    expect(lines).toMatchObject([
      { level: "warn", message: expect.stringContaining("choom"), fields: { searched: [withoutChoom] } },
    ]);

    const { scope, argvPrefix } = prepared(scopes, seatNamed("eli"));
    expect(argvPrefix).toEqual([`${withoutChoom}/systemd-run`, ...scopeArguments(scope)]);
    prepared(scopes, seatNamed("eli-2"));
    expect(lines).toHaveLength(1);
  });
});

describe("systemd seat scopes: prepare and the user's systemd", () => {
  test("with no way to reach it, the daemon says so once at start, and a seat is refused naming both variables", () => {
    const { scopes, lines } = newScopes({ binaryDirectories: [toolsFolder], userBus: NO_USER_BUS });

    expect(lines).toMatchObject([
      { level: "error", message: expect.stringContaining("XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS") },
    ]);
    expect(() => scopes.prepare(seatNamed("eli"), LIMITS)).toThrow(
      "XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS are both unset",
    );
    expect(lines).toHaveLength(1);
  });
});

describe("systemd seat scopes: the condition the real-scope tests wait on", () => {
  test("real scopes need systemd-run and a responding user manager, but not choom", () => {
    expect(canStartRealScopes({ binaryDirectories: ["/nonexistent"] })).toBe(false);
    expect(canStartRealScopes({ binaryDirectories: [withoutUserManager] })).toBe(false);
    expect(canStartRealScopes({ binaryDirectories: [withoutChoom] })).toBe(true);
  });
});

interface RecordingSystemctl {
  readonly folder: string;
  seen(): Promise<string>;
}

/** A folder whose `systemctl` writes the environment it ran with beside itself, and lists nothing. afterAll removes it. */
async function recordingSystemctl(): Promise<RecordingSystemctl> {
  const folder = await scratch.folderWith(["systemd-run", "true"], ["choom", "true"]);
  await installScript(`${folder}/systemctl`, `#!/bin/sh\nenv > "${folder}/systemctl.env"\n`);
  return { folder, seen: () => Bun.file(`${folder}/systemctl.env`).text() };
}

describe("systemd seat scopes: systemd's commands", () => {
  test("an explicit control environment replaces rather than extends the daemon's environment", async () => {
    const { folder, seen } = await recordingSystemctl();
    const inherited = newScopes({ binaryDirectories: [folder] }).scopes;
    expect(await inherited.stop(scopeNamed("seatd-spawn-eli-00000000.scope"))).toBe("stopped");
    expect((await seen()).split("\n")).toContain(`HOME=${Bun.env.HOME}`);

    const controlEnv = Object.fromEntries([["XDG_RUNTIME_DIR", "/run/user/4242"]]);
    const { scopes } = newScopes({ binaryDirectories: [folder], controlEnv });

    expect(await scopes.stop(scopeNamed("seatd-spawn-eli-00000000.scope"))).toBe("stopped");
    const stopped = (await seen()).split("\n");
    expect(await scopes.listSurvivors(SCAN_TIMEOUT_MS)).toEqual({ kind: "known", scopes: [] });
    const scanned = (await seen()).split("\n");

    expect(stopped).toContain("XDG_RUNTIME_DIR=/run/user/4242");
    expect(scanned).toContain("XDG_RUNTIME_DIR=/run/user/4242");
    expect(scanned.some((line) => line.startsWith("HOME="))).toBe(false);
  });
});

/** What a scan answers where there is no systemctl to ask: no later one can answer either. */
const NO_SCAN_EVER = {
  kind: "unknown" as const,
  impossible: expect.stringContaining("systemctl is not installed"),
};

describe("systemd seat scopes: without systemd", () => {
  test("without any systemd tools a seat may run uncapped, but stopping and scanning cannot succeed", async () => {
    const { scopes, lines } = newScopes({
      binaryDirectories: ["/nonexistent"],
      isUncappedAllowed: true,
      userBus: NO_USER_BUS,
    });
    expect(lines).toEqual([]);
    expect(scopes.prepare(seatNamed("eli"), LIMITS)).toBeUndefined();
    expect(lines).toMatchObject([{ level: "warn", message: expect.stringContaining("SECURITY WARNING") }]);
    expect(await scopes.stop(scopeNamed("seatd-spawn-eli-00000000.scope"))).toBe("failed");
    expect(await scopes.listSurvivors(SHORT_SCAN_TIMEOUT_MS)).toMatchObject(NO_SCAN_EVER);
  });

  test("systemd-run without systemctl can prepare a scope but cannot prove that no old scopes exist", async () => {
    const folder = await scratch.folderWith(["systemd-run", "true"]);
    const { scopes } = newScopes({ binaryDirectories: [folder] });
    expect(scopes.prepare(seatNamed("eli"), LIMITS)).toBeDefined();
    expect(await scopes.listSurvivors(SHORT_SCAN_TIMEOUT_MS)).toMatchObject(NO_SCAN_EVER);
  });
});
