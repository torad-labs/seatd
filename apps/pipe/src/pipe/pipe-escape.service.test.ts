import { describe, expect, test } from "bun:test";
import {
  ARGS,
  CHILD_FAILURE_EXIT,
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
import { ESCAPE_MARKER } from "./pipe-escape.policy.ts";
import { createPipeEscape } from "./pipe-escape.service.ts";
import { readyFileOf } from "./pipe-escape-handoff.policy.ts";

/*
 * The escape as a launch sees it (37-splice-bundled-seatd.md section 6.2): with the bit set and a user manager in
 * reach, the launcher writes its environment into a fresh hand-off folder, runs itself again inside a transient
 * service and answers with that run's exit. Which run launches is the claim on that file, settled in
 * `pipe-escape-watch.service.test.ts`; a run inside that wins no claim launches nothing. The edges are faked in
 * `_pipe-escape-edge.ts`, where claiming, becoming ready and the run ending are events a test drives apart.
 */

describe("the escape, when every condition holds", () => {
  test("hands the environment over in a folder, runs through systemd-run and answers with its exit", async () => {
    const edge = edgeOf({ exitCode: ESCAPED_EXIT });
    const escaped = await createPipeEscape(edge.deps).run(ARGS);
    expect(escaped).toBe(ESCAPED_EXIT);
    expect(edge.spawned).toHaveLength(1);
    const run = edge.spawned[0] ?? { argv: [], env: {} };
    expect(run.argv[0]).toBe("/usr/bin/systemd-run");
    expect(run.argv).toContain("--slice=app-seatd.slice");
    expect(run.argv).toContain(`--unit=${UNIT}`);
    expect(run.argv).toContain(`${ESCAPE_MARKER}=${HANDOFF_DIR}`);
    expect(run.argv.slice(run.argv.indexOf("--") + 1)).toEqual([
      `/proc/${LAUNCHER_PID}/exe`,
      "--program",
      "desktop",
      "/opt/claude",
      "hello $$WORLD",
    ]);
    expect(run.env).toMatchObject(envOf([[ESCAPE_MARKER, HANDOFF_DIR]]));
    expect(run.argv.some((word) => word.includes(SECRET))).toBe(false);
    expect(edge.writtenHandoffs).toHaveLength(1);
    const handedOver: unknown = JSON.parse((edge.writtenHandoffs[0] ?? { contents: "{}" }).contents);
    expect(handedOver).toMatchObject(envOf([["SECRET_KEY", SECRET]]));
    expect(edge.removedDirs).toEqual([HANDOFF_DIR]);
    expect(edge.files.size).toBe(0);
    expect(edge.lines).toEqual([]);
  });

  test("a run inside the service that exits 1 answers 1, like any exit", async () => {
    const edge = edgeOf({ exitCode: CHILD_FAILURE_EXIT });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(CHILD_FAILURE_EXIT);
    expect(edge.lines).toEqual([]);
  });

  test("a run that starts and ends before the launcher sees its pid still counts as started", async () => {
    const edge = edgeOf({ isSpawnHeld: true, exitCode: ESCAPED_EXIT });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    edge.childStarts();
    edge.childPublishesReady();
    expect(edge.childClaims()).toBe(true);
    edge.childEnds();
    edge.gate.releaseSpawn();
    expect(await running).toBe(ESCAPED_EXIT);
    expect(edge.lines).toEqual([]);
  });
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

describe("the escape and the user bus", () => {
  test("takes the manager's own socket when the session bus socket is not there", async () => {
    const edge = edgeOf({ sockets: new Set([MANAGER_SOCKET]), exitCode: MANAGER_SOCKET_EXIT });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(MANAGER_SOCKET_EXIT);
  });

  test("lets an abstract bus address through to the start itself, which is the authority", async () => {
    const env = envOf([
      ["DBUS_SESSION_BUS_ADDRESS", "unix:abstract=/tmp/dbus-x"],
      ["XDG_RUNTIME_DIR", RUNTIME_DIR],
    ]);
    const edge = edgeOf({ env, sockets: new Set(), exitCode: ESCAPED_EXIT });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(ESCAPED_EXIT);
  });
});

describe("the run inside the service, when its claim lands", () => {
  test("holds its stops, stands ready, puts the environment back, drops the marker, and goes on", async () => {
    const handedOver: Record<string, string> = Object.fromEntries([
      ["SECRET_KEY", SECRET],
      ["XDG_RUNTIME_DIR", RUNTIME_DIR],
    ]);
    const env = envOf([[ESCAPE_MARKER, HANDOFF_DIR]]);
    const edge = edgeOf({ env, handoffText: JSON.stringify(handedOver) });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBeUndefined();
    expect(edge.signalEvents).toEqual(["guard"]);
    expect(edge.restored).toEqual([handedOver]);
    expect(edge.readyWrites).toEqual([{ path: readyFileOf(HANDOFF_DIR), pid: LAUNCHER_PID }]);
    expect(edge.markerClears).toEqual([ESCAPE_MARKER]);
    expect(edge.spawned).toEqual([]);
    expect(edge.lookedAt).toEqual([]);
  });

  test("a hand-off it cannot announce is never claimed, leaving the launcher's claim to win", async () => {
    const edge = edgeOf({
      env: envOf([[ESCAPE_MARKER, HANDOFF_DIR]]),
      handoffText: "{}",
      canWriteReady: false,
    });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(UNCLAIMED_EXIT);
    expect(edge.readyWrites).toEqual([]);
    expect(edge.restored).toEqual([]);
    expect(edge.markerClears).toEqual([]);
    expect(edge.spawned).toEqual([]);
    expect(edge.files.size).toBe(1);
  });
});

describe("the run inside the service, holding no claim", () => {
  test("a claim the launcher's unlink beats ends this run, though its ready file stood first", async () => {
    const env = envOf([[ESCAPE_MARKER, HANDOFF_DIR]]);
    const edge = edgeOf({ env, handoffText: "{}", isClaimLost: true });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(UNCLAIMED_EXIT);
    expect(edge.readyWrites).toEqual([{ path: readyFileOf(HANDOFF_DIR), pid: LAUNCHER_PID }]);
    expect(edge.restored).toEqual([]);
    expect(edge.markerClears).toEqual([]);
    expect(edge.spawned).toEqual([]);
  });

  test("a hand-off the checks refuse ends this run, left standing for the launcher's own claim", async () => {
    const env = envOf([[ESCAPE_MARKER, HANDOFF_DIR]]);
    const edge = edgeOf({ env, handoffText: "planted", isHandoffRefused: true });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(UNCLAIMED_EXIT);
    expect(edge.restored).toEqual([]);
    expect(edge.readyWrites).toEqual([]);
    expect(edge.markerClears).toEqual([]);
    expect(edge.spawned).toEqual([]);
    expect(edge.files.size).toBe(1);
  });

  test.each([
    ["set by the escape", "1"],
    ["present but empty", ""],
  ])("with the marker %s and no hand-off to claim, ends without launching", async (_case, marker) => {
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
  });
});

describe("the escape, when the launch stays in place", () => {
  test("does nothing off Linux, without looking at any Linux edge or naming itself", async () => {
    const edge = edgeOf({ isLinux: false });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBeUndefined();
    expect(edge.spawned).toEqual([]);
    expect(edge.lookedAt).toEqual([]);
    expect(edge.lookedAt).not.toContain("self");
    expect(edge.lines).toEqual([]);
  });

  test("does nothing when the bit is clear, and says nothing", async () => {
    const edge = edgeOf({ status: WITHOUT_BIT });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBeUndefined();
    expect(edge.spawned).toEqual([]);
    expect(edge.lookedAt).not.toContain("self");
    expect(edge.lines).toEqual([]);
  });

  test("does nothing when the status cannot be read", async () => {
    const edge = edgeOf({ hasStatus: false });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBeUndefined();
    expect(edge.spawned).toEqual([]);
  });
});

describe("the escape fails open before the start, with one line", () => {
  test("when systemd-run is not on PATH", async () => {
    const edge = edgeOf({ hasSystemdRun: false });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBeUndefined();
    expect(edge.spawned).toEqual([]);
    expect(edge.createdDirs).toEqual([]);
    expect(edge.lines).toHaveLength(1);
    expect(edge.lines[0]).toContain("runs in place");
  });

  test("when no user bus socket is there, or the environment names no bus at all", async () => {
    const noSocket = edgeOf({ sockets: new Set() });
    expect(await createPipeEscape(noSocket.deps).run(ARGS)).toBeUndefined();
    expect(noSocket.spawned).toEqual([]);
    expect(noSocket.lines).toHaveLength(1);
    const noBus = edgeOf({ env: envOf([["SECRET_KEY", SECRET]]) });
    expect(await createPipeEscape(noBus.deps).run(ARGS)).toBeUndefined();
    expect(noBus.spawned).toEqual([]);
    expect(noBus.lines).toHaveLength(1);
  });

  test("when the hand-off folder cannot be made, or its file cannot be written", async () => {
    const noDir = edgeOf({ canCreateDir: false });
    expect(await createPipeEscape(noDir.deps).run(ARGS)).toBeUndefined();
    expect(noDir.spawned).toEqual([]);
    expect(noDir.lines).toHaveLength(1);
    const noFile = edgeOf({ canWriteHandoff: false });
    expect(await createPipeEscape(noFile.deps).run(ARGS)).toBeUndefined();
    expect(noFile.spawned).toEqual([]);
    expect(noFile.removedDirs).toEqual([HANDOFF_DIR]);
    expect(noFile.lines).toHaveLength(1);
  });
});

describe("the escape fails open at the start, with one line", () => {
  test("when starting systemd-run throws, and the line carries no secret", async () => {
    const edge = edgeOf({ spawnError: new Error("Executable not found in $PATH") });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBeUndefined();
    expect(edge.removedDirs).toEqual([HANDOFF_DIR]);
    expect(edge.files.size).toBe(0);
    expect(edge.lines).toHaveLength(1);
    expect((edge.lines[0] ?? "").includes(SECRET)).toBe(false);
  });

  test("when systemd-run ends and the launcher's claim says the service's process never launched", async () => {
    const edge = edgeOf({ isReadyAtSpawn: false, exitCode: CHILD_FAILURE_EXIT });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBeUndefined();
    expect(edge.spawned).toHaveLength(1);
    expect(edge.removedDirs).toEqual([HANDOFF_DIR]);
    expect(edge.files.size).toBe(0);
    expect(edge.lines).toHaveLength(1);
    expect(edge.lines[0]).toContain("runs in place");
  });
});
