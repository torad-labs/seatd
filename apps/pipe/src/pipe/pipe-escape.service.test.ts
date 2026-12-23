import { describe, expect, test } from "bun:test";
import {
  ARGS,
  ESCAPED_EXIT,
  edgeOf,
  envOf,
  HANDOFF_DIR,
  LAUNCHER_PID,
  MANAGER_SOCKET,
  MANAGER_SOCKET_EXIT,
  RUNTIME_DIR,
  SECRET,
  UNCLAIMED_EXIT,
  UNIT,
  WITHOUT_BIT,
} from "./_pipe-escape-edge.ts";
import {
  GENERATOR_SEED,
  type GeneratedEnv,
  generatedEnvOf,
  ROUND_COUNT,
  seeded,
} from "./_pipe-escape-generated.ts";
import { CHILD_PID } from "./_pipe-escape-recording.ts";
import { ESCAPE_MARKER } from "./pipe-escape.policy.ts";
import { createPipeEscape } from "./pipe-escape.service.ts";

/*
 * The escape as a launch sees it (37-splice-bundled-seatd.md section 6.2): with the bit set and a user manager in
 * reach, the launcher writes its environment into a fresh hand-off folder, runs itself again inside a transient
 * service and answers with that run's exit. Which run launches is the claim on that file, settled in
 * `pipe-escape-watch.service.test.ts`; a run inside that wins no claim launches nothing. The edges are faked in
 * `_pipe-escape-edge.ts`, where claiming, becoming ready and the run ending are events a test drives apart.
 */

const SHELL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const FORWARDED: Record<string, string> = Object.fromEntries([
  ["XDG_RUNTIME_DIR", RUNTIME_DIR],
  ["PATH", "/usr/bin"],
  ["SECRET_KEY", SECRET],
]);

const SYSTEMD_OPTIONS = [
  "--user",
  "--pipe",
  "--wait",
  "--quiet",
  "--collect",
  "--same-dir",
  "--service-type=exec",
];
test("via the manager socket alone, the child claims and restores its hand-off before systemd-run returns", async () => {
  const runnerEnv = envOf([...Object.entries(FORWARDED), ["LISTEN_FDS", "2"], ["A=B", "not a name"]]);
  const env = { ...runnerEnv, ...envOf([["GONE", undefined]]) };
  const edge = edgeOf({
    env,
    sockets: new Set([MANAGER_SOCKET]),
    isSpawnHeld: true,
    exitCode: MANAGER_SOCKET_EXIT,
  });
  const running = createPipeEscape(edge.deps).run([...ARGS, "--model=$ecret", "pay-$$-now"]);
  await edge.gate.whenSpawned;
  const run = edge.spawned[0] ?? { argv: [], env: {} };
  expect(run.argv).toEqual([
    "/usr/bin/systemd-run",
    ...SYSTEMD_OPTIONS,
    `--unit=${UNIT}`,
    "-E",
    `${ESCAPE_MARKER}=${HANDOFF_DIR}`,
    "--",
    `/proc/${LAUNCHER_PID}/exe`,
    "--program",
    "desktop",
    "/opt/claude",
    "hello $$WORLD",
    "--model=$$ecret",
    "pay-$$$$-now",
  ]);
  expect<typeof runnerEnv>(run.env).toEqual({ ...runnerEnv, [ESCAPE_MARKER]: HANDOFF_DIR });
  expect(edge.writtenHandoffs).toHaveLength(1);
  const [handoff] = edge.writtenHandoffs;
  expect(handoff?.path).toBe(`${HANDOFF_DIR}/env.json`);
  expect(JSON.parse(handoff?.contents ?? "{}")).toEqual(FORWARDED);

  // The child finishes before the launcher can observe its pid. Use the same ticket for both runs.
  const before = [...edge.lookedAt];
  edge.childStarts();
  const child = edgeOf({ recording: edge, pid: CHILD_PID, env: run.env });
  expect(await createPipeEscape(child.deps).run(ARGS)).toBeUndefined();
  expect(edge.signalEvents).toEqual(["guard"]);
  expect(edge.restored).toEqual([FORWARDED]);
  expect(edge.readyWrites).toEqual([{ path: `${HANDOFF_DIR}/ready`, pid: CHILD_PID }]);
  expect(edge.files.has(`${HANDOFF_DIR}/env.json`)).toBe(false);
  expect(edge.markerClears).toEqual([ESCAPE_MARKER]);
  expect(edge.spawned).toHaveLength(1);
  expect(edge.lookedAt).toEqual(before);
  edge.childEnds();
  edge.gate.releaseSpawn();
  expect(await running).toBe(MANAGER_SOCKET_EXIT);
  expect(edge.removedDirs).toEqual([HANDOFF_DIR]);
  expect(edge.files.size).toBe(0);
  expect(edge.lines).toEqual([]);
});

describe("no environment value is ever a word of the escape's argv", () => {
  test("over generated environments driven through the escape itself", async () => {
    const next = seeded(GENERATOR_SEED);
    const rounds: GeneratedEnv[] = [];
    for (let round = 0; round < ROUND_COUNT; round += 1) {
      rounds.push(generatedEnvOf(next, round));
    }
    await Promise.all(
      rounds.map(async ({ env, values }: GeneratedEnv): Promise<void> => {
        const fullEnv = Object.fromEntries([...Object.entries(env), ["XDG_RUNTIME_DIR", RUNTIME_DIR]]);
        const edge = edgeOf({ env: fullEnv, exitCode: ESCAPED_EXIT });
        expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(ESCAPED_EXIT);
        expect(edge.spawned).toHaveLength(1);
        const noArgv: readonly string[] = [];
        const { argv } = edge.spawned[0] ?? { argv: noArgv };
        expect(Object.hasOwn(edge.spawned[0]?.env ?? {}, "__proto__")).toBe(true);
        const inside = edgeOf({
          env: envOf([[ESCAPE_MARKER, HANDOFF_DIR]]),
          handoffText: edge.writtenHandoffs[0]?.contents ?? "",
        });
        expect(await createPipeEscape(inside.deps).run(ARGS)).toBeUndefined();
        const valid = Object.entries(fullEnv).filter(([name]) => SHELL_IDENTIFIER.test(name));
        expect(inside.restored).toEqual([Object.fromEntries(valid)]);
        expect(Object.hasOwn(inside.restored[0] ?? {}, "__proto__")).toBe(true);
        const leaks = argv.filter((word) => values.some((value) => word.includes(value)));
        expect(leaks).toEqual([]);
        const assigned = argv
          .slice(0, argv.indexOf("--"))
          .filter(
            (word) =>
              word.includes("=") && !word.startsWith("--unit=") && !word.startsWith("--service-type="),
          );
        expect(assigned).toEqual([`${ESCAPE_MARKER}=${HANDOFF_DIR}`]);
      }),
    );
  });
});

test("an abstract bus address needs no socket on disk to attempt the launch", async () => {
  const env = envOf([
    ["DBUS_SESSION_BUS_ADDRESS", "unix:abstract=/tmp/dbus-x"],
    ["XDG_RUNTIME_DIR", RUNTIME_DIR],
  ]);
  const edge = edgeOf({ env, sockets: new Set(), exitCode: ESCAPED_EXIT });
  expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(ESCAPED_EXIT);
});

describe("the run inside the service, holding no claim", () => {
  test("only a trusted hand-off with a writable ready marker may consume the ticket", async () => {
    const env = envOf([[ESCAPE_MARKER, HANDOFF_DIR]]);
    const blocked = edgeOf({ env, handoffText: "{}", canWriteReady: false });
    const untrusted = edgeOf({ env, handoffText: "planted", isHandoffRefused: true });
    for (const edge of [blocked, untrusted]) {
      expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(UNCLAIMED_EXIT);
      expect(edge.readyWrites).toEqual([]);
      expect(edge.restored).toEqual([]);
      expect(edge.markerClears).toEqual([]);
      expect(edge.spawned).toEqual([]);
      expect(edge.files.size).toBe(1);
    }
  });

  test("a claim the launcher's unlink beats ends this run, though its ready file stood first", async () => {
    const env = envOf([[ESCAPE_MARKER, HANDOFF_DIR]]);
    const edge = edgeOf({ env, handoffText: "{}", isClaimLost: true });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(UNCLAIMED_EXIT);
    expect(edge.readyWrites).toEqual([{ path: `${HANDOFF_DIR}/ready`, pid: LAUNCHER_PID }]);
    expect(edge.restored).toEqual([]);
    expect(edge.markerClears).toEqual([]);
    expect(edge.spawned).toEqual([]);
  });

  test("even an empty marker without a ticket forbids a second launch", async () => {
    for (const marker of ["1", ""]) {
      const env = envOf([
        ["XDG_RUNTIME_DIR", RUNTIME_DIR],
        [ESCAPE_MARKER, marker],
      ]);
      const edge = edgeOf({ env });
      expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(UNCLAIMED_EXIT);
      expect(edge.restored).toEqual([]);
      expect(edge.readyWrites).toEqual([]);
      expect(edge.markerClears).toEqual([]);
      expect(edge.spawned).toEqual([]);
      expect(edge.lookedAt).toEqual([]);
    }
  });
});

test("only an observed Linux restriction starts escape preparation", async () => {
  const elsewhere = edgeOf({ isLinux: false });
  const clear = edgeOf({ status: WITHOUT_BIT });
  const unreadable = edgeOf({ hasStatus: false });
  for (const edge of [elsewhere, clear, unreadable]) {
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBeUndefined();
    expect(edge.spawned).toEqual([]);
    expect(edge.createdDirs).toEqual([]);
    expect(edge.lines).toEqual([]);
  }
  expect(elsewhere.lookedAt).toEqual([]);
  expect(clear.lookedAt).not.toContain("self");
});

test("unavailable launch prerequisites fall back once, leaking neither the hand-off nor its secrets", async () => {
  const unavailable = [
    edgeOf({ hasSystemdRun: false }),
    edgeOf({ sockets: new Set() }),
    edgeOf({ env: envOf([["SECRET_KEY", SECRET]]) }),
    edgeOf({ canCreateDir: false }),
    edgeOf({ canWriteHandoff: false }),
    edgeOf({ spawnError: new Error("Executable not found in $PATH") }),
  ];
  for (const [index, edge] of unavailable.entries()) {
    expect(await createPipeEscape(edge.deps).run(ARGS), String(index)).toBeUndefined();
    expect(edge.files.size).toBe(0);
    expect(edge.removedDirs).toEqual(edge.createdDirs);
    expect(edge.lines).toHaveLength(1);
    expect(edge.lines[0]).toContain("runs in place");
    expect(edge.lines[0]).not.toContain(SECRET);
  }
  expect(unavailable.at(0)?.createdDirs).toEqual([]);
  expect(unavailable.at(-2)?.removedDirs).toEqual([HANDOFF_DIR]);
  expect(unavailable.at(-1)?.removedDirs).toEqual([HANDOFF_DIR]);
  expect(unavailable.slice(0, -1).flatMap((edge) => edge.spawned)).toEqual([]);
});
