import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import {
  assistantTurn,
  BUILDER_SESSION,
  createFleetWorld,
  FAST_TEST_TIMEOUT_MS,
  type FleetDaemon,
  type FleetScene,
  NEIGHBOUR_SESSION,
} from "./_fleet.ts";
import { claudeTranscriptPath, lastSpecOf, refusalOf, scriptOf, unwrap } from "./_harness.ts";

/**
 * The status verb over a booted daemon, through the real socket: it names where each part of its
 * answer came from, and says so when there is nothing to report.
 */

const ACTIVITY_WAIT_ATTEMPTS = 100;
const QUIET_INTERVAL_MS = 2500;
/** The shape of the session id a fresh claude start pins. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const world = createFleetWorld();
afterEach(world.runAll);

interface ResumedBuilder {
  readonly daemon: FleetDaemon;
  readonly scene: FleetScene;
  readonly pid: number;
}

/** The seat is declared with the session it runs and resumed into it, so its transcript is that one. */
async function resumeBuilder(): Promise<ResumedBuilder> {
  const scene = await world.newScene();
  const daemon = await world.boot(scene.home, {
    scriptFor: scriptOf(["ok\r\n"]),
    transcriptHomeDir: scene.transcriptHome,
    storage: "sqlite-file",
  });
  unwrap(
    await daemon.host.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: scene.workDir,
      harnessSessionId: BUILDER_SESSION,
    }),
  );
  const started = unwrap(await daemon.host.resume("builder-a"));
  unwrap(await daemon.host.write({ seat: "builder-a", bytes: "show status" }));
  return { daemon, scene, pid: started.pid };
}

async function waitForActivity(daemon: FleetDaemon, state: string): Promise<StatusResult> {
  for (let attempt = 0; attempt < ACTIVITY_WAIT_ATTEMPTS; attempt += 1) {
    const status = unwrap(await daemon.host.status("observed"));
    if (status.activity?.evidence?.state === state) {
      return status;
    }
    await Bun.sleep(1);
  }
  throw new Error(`seat activity never became ${state}`);
}

describe("observed terminal activity", () => {
  test("plain output shows work, silence stays uncertain, and natural exit is dead", async () => {
    const scene = await world.newScene();
    const daemon = await world.boot(scene.home, {
      execPolicy: "any",
      scriptFor: () => ({
        turns: [
          { output: new TextEncoder().encode("response required\r\n"), exitCode: undefined },
          { output: new Uint8Array(0), exitCode: 0 },
        ],
      }),
    });
    unwrap(await daemon.host.spawn({ seat: "observed", provider: "/bin/cat" }));
    expect((await waitForActivity(daemon, "unknown")).activity?.lastOutputAt).toBeUndefined();
    daemon.root.clock.advance(QUIET_INTERVAL_MS);
    expect((await waitForActivity(daemon, "unknown")).activity?.lastOutputAt).toBeUndefined();
    unwrap(await daemon.host.write({ seat: "observed", bytes: "go" }));
    const active = await waitForActivity(daemon, "working");
    expect(active.activity?.lastOutputAt).toBe(daemon.root.clock.now());

    await Bun.write(
      daemon.root.config.harnessProfilesPath,
      JSON.stringify([{ provider: "cat", executable: "cat", status: { waiting: ["response required"] } }]),
    );
    await daemon.root.signals.reload();
    daemon.root.clock.advance(QUIET_INTERVAL_MS);
    // Simulated PIDs have no readable kernel evidence. A retained prompt cannot erase that uncertainty.
    expect(
      (await waitForActivity(daemon, "unknown")).activity?.evidence?.uncertainties.length,
    ).toBeGreaterThan(0);
    unwrap(await daemon.host.write({ seat: "observed", bytes: "exit" }));
    expect((await waitForActivity(daemon, "dead")).activity?.source).toBe("process");
  });
});

describe("status of a seat resumed into its declared session", () => {
  test(
    "the declared transcript outranks the screen, never a neighbour's, without exposing the session",
    async () => {
      const { daemon, scene, pid } = await resumeBuilder();
      const { transcriptHome, workDir } = scene;
      const { args } = lastSpecOf(daemon.recording, "builder-a");
      expect(args).toEqual(["--effort", "high", "--resume", BUILDER_SESSION, "--name", "builder-a"]);

      const fromScreen = unwrap(await daemon.host.status("builder-a"));
      expect(fromScreen).toMatchObject({
        process: { pid, hasExited: false },
        processSource: "process",
        screenSource: "screen",
        episodeSource: "none",
        declarationSource: "declaration",
        declaration: { provider: "claude", workDir, effort: "high" },
        lastAssistant: { text: "ok", source: "screen" },
      });
      expect(fromScreen.screen?.hash.length).toBeGreaterThan(0);
      expect(fromScreen.episode).toBeUndefined();
      expect(JSON.stringify(fromScreen)).not.toContain(BUILDER_SESSION);
      expect(fromScreen.launch?.argv).toContain("{session}");
      expect(fromScreen.activity?.source).toBe("output");

      // A neighbour's transcript in the same folder is not this seat's, however new it is.
      await Bun.write(
        claudeTranscriptPath({ transcriptHome, workDir, sessionId: NEIGHBOUR_SESSION }),
        assistantTurn("the neighbour's reply"),
      );
      expect(unwrap(await daemon.host.status("builder-a")).lastAssistant).toEqual({
        text: "ok",
        source: "screen",
      });

      // Once the harness has written an assistant turn into the declared session's transcript, the
      // transcript outranks the screen.
      await Bun.write(
        claudeTranscriptPath({ transcriptHome, workDir, sessionId: BUILDER_SESSION }),
        assistantTurn("all builders reported in"),
      );
      const fromTranscript = unwrap(await daemon.host.status("builder-a"));
      expect(fromTranscript.lastAssistant).toEqual({
        text: "all builders reported in",
        source: "transcript",
      });

      expect(fromTranscript.activity?.source).toBe("output");
      expect(JSON.stringify(fromTranscript)).not.toContain(BUILDER_SESSION);
    },
    FAST_TEST_TIMEOUT_MS,
  );
});

describe("status of a seat started fresh, its new session pinned", () => {
  test(
    "only starting the declaration makes status available, with a redacted pin and no assistant text",
    async () => {
      const scene = await world.newScene();
      const daemon = await world.boot(scene.home, { scriptFor: scriptOf([]) });
      unwrap(await daemon.host.declare({ seat: "builder-a", provider: "claude", workDir: scene.workDir }));
      expect(refusalOf(await daemon.host.status("ghost-seat")).error).toBe("UNKNOWN_SEAT");
      expect(refusalOf(await daemon.host.status("builder-a")).error).toBe("UNKNOWN_SEAT");
      unwrap(await daemon.host.start({ seat: "builder-a" }));
      const { args } = lastSpecOf(daemon.recording, "builder-a");
      const pinned = args[args.indexOf("--session-id") + 1] ?? "";
      expect(pinned).toMatch(UUID);
      const status = unwrap(await daemon.host.status("builder-a"));
      expect(status.launch?.argv).toContain("{session}");
      expect(JSON.stringify(status)).not.toContain(pinned);
      expect(status.lastAssistant).toEqual({ text: "No status available for builder-a.", source: "none" });
    },
    FAST_TEST_TIMEOUT_MS,
  );
});

describe("status distinguishes a spawn from a start", () => {
  test(
    "a labeled ad hoc seat and a declared peer report only their own episode and declaration",
    async () => {
      const { home, workDir } = await world.newScene();
      const daemon = await world.boot(home, { scriptFor: scriptOf([]) });
      unwrap(await daemon.host.spawn({ seat: "gym-a", provider: "claude", episodeLabel: "ep-7" }));

      unwrap(await daemon.host.start({ seat: "builder-a", provider: "claude", workDir, effort: "low" }));

      const status = unwrap(await daemon.host.status("gym-a"));

      expect(status.episodeSource).toBe("episode");
      expect(status.episode?.label).toBe("ep-7");
      expect(status.episode?.startedAt).toBeGreaterThanOrEqual(0);
      expect(status.declarationSource).toBe("none");
      expect(status.declaration).toBeUndefined();

      const started = unwrap(await daemon.host.status("builder-a"));
      expect(started.episodeSource).toBe("none");
      expect(started.episode).toBeUndefined();
      expect(started.declarationSource).toBe("declaration");
      expect(started.declaration?.workDir).toBe(workDir);
      expect(started.declaration?.effort).toBe("low");
    },
    FAST_TEST_TIMEOUT_MS,
  );
});
