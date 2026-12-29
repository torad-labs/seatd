import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { appendTo, BUILDER_SESSION, createFleetWorld } from "./_fleet.ts";
import { drive, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
import { customTitle, seatNames, seededTranscript } from "./_name-watch.ts";

/*
 * The name a launch's own arguments set across a takeover from the terminal holder: the adoption reads the
 * same launch from the tag, so a seat whose launch carried `-n` keeps its declared name while its record still
 * says it, and renames on a person's later one.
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

describe("the launch's own name across a takeover from the holder", () => {
  test("an adopted seat whose launch carried -n keeps its declared name while its record still says it, and renames on a person's later one", async () => {
    const scene = await world.newScene();
    const home = await holders.freshHome();
    const holder = memoryHolder();
    const transcript = await seededTranscript(scene, customTitle("lab", BUILDER_SESSION));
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
        extraArgs: ["-n", "lab"],
      }),
    );
    unwrap(await drive(first.root, first.host.resume("builder-a")));
    first.root.clock.advance(TWO_NAME_READS_MS);
    await Bun.sleep(REAL_SETTLE_MS);
    expect(await seatNames(first)).toEqual(["builder-a"]);
    expect(await first.stop()).toBe(0);

    // The adoption reads the launch the tag carried, `-n lab` among it, so the record's lab is still no person's.
    const second = await holders.bootOver(home, holder, {
      transcriptHomeDir: scene.transcriptHome,
      harnessProfiles: ADOPTED_PROFILES,
    });
    second.root.clock.advance(TWO_NAME_READS_MS);
    await Bun.sleep(REAL_SETTLE_MS);
    expect(await seatNames(second)).toEqual(["builder-a"]);

    await appendTo(transcript, customTitle("Composer fix", BUILDER_SESSION));
    const renamed = await awaitValue(
      second,
      async () => (await seatNames(second)).find((seat) => seat === "work-composer-fix"),
      { what: "the adopted seat renamed after the person's title" },
    );
    expect(renamed).toBe("work-composer-fix");
  });
});
