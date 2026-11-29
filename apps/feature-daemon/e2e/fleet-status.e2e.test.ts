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

describe("status of a seat resumed into its declared session, before its transcript exists", () => {
  test(
    "reports process, screen and declaration, and the newest assistant text from the screen until a transcript exists",
    async () => {
      const { daemon, scene, pid } = await resumeBuilder();
      expect(lastSpecOf(daemon.recording, "builder-a").args).toEqual([
        "--effort",
        "high",
        "--resume",
        BUILDER_SESSION,
        "--name",
        "builder-a",
      ]);

      // Until the declared session's transcript exists, the last line of the screen answers, and says so.
      const fromScreen = unwrap(await daemon.host.status("builder-a"));
      expect(fromScreen.process.pid).toBe(pid);
      expect(fromScreen.process.hasExited).toBe(false);
      expect(fromScreen.processSource).toBe("process");
      expect(fromScreen.screenSource).toBe("screen");
      expect(fromScreen.screen?.hash.length).toBeGreaterThan(0);
      expect(fromScreen.episodeSource).toBe("none");
      expect(fromScreen.episode).toBeUndefined();
      expect(fromScreen.declarationSource).toBe("declaration");
      expect(fromScreen.declaration?.provider).toBe("claude");
      expect(fromScreen.declaration?.workDir).toBe(scene.workDir);
      expect(fromScreen.declaration?.effort).toBe("high");
      // The declared session finds the transcript, and status never hands it out.
      expect(JSON.stringify(fromScreen)).not.toContain(BUILDER_SESSION);
      // What it runs is still said, the session it resumes standing in its place.
      expect(fromScreen.launch?.argv).toContain("{session}");
      expect(fromScreen.lastAssistant).toEqual({ text: "ok", source: "screen" });
    },
    FAST_TEST_TIMEOUT_MS,
  );
});

describe("status of a seat started fresh, its new session pinned", () => {
  test(
    "says what it runs with the pinned session standing in its place, and never hands the session out",
    async () => {
      const scene = await world.newScene();
      const daemon = await world.boot(scene.home, { scriptFor: scriptOf(["ok\r\n"]) });
      unwrap(await daemon.host.declare({ seat: "builder-a", provider: "claude", workDir: scene.workDir }));
      unwrap(await daemon.host.start({ seat: "builder-a" }));
      const { args } = lastSpecOf(daemon.recording, "builder-a");
      const pinned = args[args.indexOf("--session-id") + 1] ?? "";
      expect(pinned).toMatch(UUID);
      const status = unwrap(await daemon.host.status("builder-a"));
      expect(status.launch?.argv).toContain("{session}");
      expect(JSON.stringify(status)).not.toContain(pinned);
    },
    FAST_TEST_TIMEOUT_MS,
  );
});

describe("status of a seat resumed into its declared session, once transcripts exist", () => {
  test(
    "takes the newest assistant text from the declared session's transcript, never a neighbour's",
    async () => {
      const { daemon, scene } = await resumeBuilder();
      const { transcriptHome, workDir } = scene;
      const fromScreen = unwrap(await daemon.host.status("builder-a"));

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

      // Activity is a separate observation; assistant text retains its original provenance.
      expect(fromScreen.activity?.source).toBe("output");
      expect(fromTranscript.activity?.source).toBe("output");
    },
    FAST_TEST_TIMEOUT_MS,
  );
});

describe("status of a seat with little to report", () => {
  test(
    "a seat with nothing on its screen and no transcript says there is nothing",
    async () => {
      const scene = await world.newScene();
      const daemon = await world.boot(scene.home, { scriptFor: scriptOf([]) });
      unwrap(await daemon.host.declare({ seat: "builder-a", provider: "claude", workDir: scene.workDir }));
      unwrap(await daemon.host.start({ seat: "builder-a" }));

      const status = unwrap(await daemon.host.status("builder-a"));

      expect(status.lastAssistant).toEqual({ text: "No status available for builder-a.", source: "none" });
    },
    FAST_TEST_TIMEOUT_MS,
  );

  test(
    "a labeled episode is the episode section, and a seat spawned ad hoc has no declaration",
    async () => {
      const home = await world.newHome();
      const daemon = await world.boot(home, { scriptFor: scriptOf([]) });
      unwrap(await daemon.host.spawn({ seat: "gym-a", provider: "claude", episodeLabel: "ep-7" }));

      const status = unwrap(await daemon.host.status("gym-a"));

      expect(status.episodeSource).toBe("episode");
      expect(status.episode?.label).toBe("ep-7");
      expect(status.episode?.startedAt).toBeGreaterThanOrEqual(0);
      expect(status.declarationSource).toBe("none");
      expect(status.declaration).toBeUndefined();
    },
    FAST_TEST_TIMEOUT_MS,
  );
});

describe("status of a seat that was started or declared", () => {
  test(
    "a start with its own provider and folder leaves a declaration behind",
    async () => {
      const scene = await world.newScene();
      const daemon = await world.boot(scene.home, { scriptFor: scriptOf([]) });
      const { workDir } = scene;
      unwrap(await daemon.host.start({ seat: "builder-a", provider: "claude", workDir, effort: "low" }));

      const status = unwrap(await daemon.host.status("builder-a"));

      expect(status.declarationSource).toBe("declaration");
      expect(status.declaration?.workDir).toBe(workDir);
      expect(status.declaration?.effort).toBe("low");
    },
    FAST_TEST_TIMEOUT_MS,
  );

  test(
    "a seat the daemon has never run is unknown, declared or not",
    async () => {
      const scene = await world.newScene();
      const daemon = await world.boot(scene.home, { scriptFor: scriptOf([]) });
      unwrap(
        await daemon.host.declare({ seat: "declared-only", provider: "claude", workDir: scene.workDir }),
      );

      expect(refusalOf(await daemon.host.status("ghost-seat")).error).toBe("UNKNOWN_SEAT");
      expect(refusalOf(await daemon.host.status("declared-only")).error).toBe("UNKNOWN_SEAT");
    },
    FAST_TEST_TIMEOUT_MS,
  );
});
