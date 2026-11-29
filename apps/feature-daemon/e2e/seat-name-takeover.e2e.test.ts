import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { appendTo, BUILDER_SESSION, createFleetWorld, type FleetScene } from "./_fleet.ts";
import { type BootedDaemon, claudeTranscriptPath, drive, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

/*
 * The name a launch's own arguments set across a takeover from the terminal holder (33-session-names.md section 2):
 * the adoption reads the same launch from the tag, so a seat whose launch carried `-n` keeps its declared name
 * while its record still says it, and renames on a person's later one.
 */

// Each test boots daemons and drives their manual clock; at a high load that took longer than Bun's default 5 s.
const TEST_TIMEOUT_MS = 30_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const TWO_NAME_READS_MS = 5000;
const REAL_SETTLE_MS = 5;

/**
 * The takeover test's Claude profile: the transcript folders under the seat's HOME alone, since the holder's
 * terminals are processes no observer can read an environment of.
 */
const ADOPTED_PROFILES = JSON.stringify([
  {
    provider: "claude",
    transcripts: {
      format: "processRecords",
      recordsDir: "~/.claude/sessions",
      projectsDir: "~/.claude/projects",
      pidField: "pid",
      procStartField: "procStart",
      procStartForms: ["start", "utc-ctime-seconds"],
    },
  },
]);

const cleanups = createCleanups();
const holders = memoryHolderRig(cleanups);
const world = createFleetWorld();

afterEach(async () => {
  await cleanups.runAll();
  await world.runAll();
});

async function listedRows(host: BootedDaemon["host"]): Promise<readonly { seat: string }[]> {
  return unwrap(await host.list()).seats.map((row) => ({ seat: row.seat }));
}

/** The declared session's transcript, seeded with a turn and whatever `before` adds. */
async function seededTranscript(scene: FleetScene, before: string): Promise<string> {
  const transcript = claudeTranscriptPath({
    transcriptHome: scene.transcriptHome,
    workDir: scene.workDir,
    sessionId: BUILDER_SESSION,
  });
  await appendTo(
    transcript,
    `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n${before}`,
  );
  return transcript;
}

function customTitle(name: string): string {
  return `${JSON.stringify({ type: "custom-title", customTitle: name, sessionId: BUILDER_SESSION })}\n`;
}

describe("the launch's own name across a takeover from the holder", () => {
  test("an adopted seat whose launch carried -n keeps its declared name while its record still says it, and renames on a person's later one", async () => {
    const scene = await world.newScene();
    const home = await holders.freshHome();
    const holder = memoryHolder();
    const transcript = await seededTranscript(scene, customTitle("eli"));
    const first = await holders.bootOver(home, holder, {
      transcriptHomeDir: scene.transcriptHome,
      harnessProfiles: ADOPTED_PROFILES,
    });
    unwrap(
      await first.host.declare({
        seat: "builder-a",
        provider: "claude",
        workDir: scene.workDir,
        harnessSessionId: BUILDER_SESSION,
        extraArgs: ["-n", "eli"],
      }),
    );
    unwrap(await drive(first.root, first.host.resume("builder-a")));
    first.root.clock.advance(TWO_NAME_READS_MS);
    await Bun.sleep(REAL_SETTLE_MS);
    expect(await listedRows(first.host)).toEqual([{ seat: "builder-a" }]);
    expect(await first.stop()).toBe(0);

    // The adoption reads the launch the tag carried, `-n eli` among it, so the record's eli is still no person's.
    const second = await holders.bootOver(home, holder, {
      transcriptHomeDir: scene.transcriptHome,
      harnessProfiles: ADOPTED_PROFILES,
    });
    second.root.clock.advance(TWO_NAME_READS_MS);
    await Bun.sleep(REAL_SETTLE_MS);
    expect(await listedRows(second.host)).toEqual([{ seat: "builder-a" }]);

    await appendTo(transcript, customTitle("Composer fix"));
    const renamed = await awaitValue(
      second,
      async () => (await listedRows(second.host)).find((row) => row.seat === "work-composer-fix"),
      { what: "the adopted seat renamed after the person's title" },
    );
    expect(renamed.seat).toBe("work-composer-fix");
  });
});
