import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { appendTo, BUILDER_SESSION, createFleetWorld, type FleetDaemon, type FleetScene } from "./_fleet.ts";
import { claudeTranscriptPath, drive, lastSpecOf, refusalOf, scriptOf, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";

/*
 * One name per seat and its harness session (33-session-names.md), over a booted daemon through the real socket:
 * `seatRename` while the seat's process runs, the old name an alias for that process's life, the next episode under
 * the new name, a takeover calling the seat by its new name, and a session named at launch, at a rename, and
 * followed when a person renames it.
 */

// Each test boots a daemon and drives its manual clock; at a high load that took longer than Bun's default 5 s.
const TEST_TIMEOUT_MS = 30_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const LAUNCHED = "lab-1";
const TWO_NAME_READS_MS = 5000;
const REAL_SETTLE_MS = 5;
const RENAMED = "seatd-dev-composer";
const RESUME_ARGS: readonly string[] = ["--effort", "high", "--resume", BUILDER_SESSION];

const cleanups = createCleanups();
const holders = memoryHolderRig(cleanups);
const world = createFleetWorld();

afterEach(async () => {
  await cleanups.runAll();
  await world.runAll();
});

async function listedRows(host: FleetDaemon["host"]): Promise<readonly { seat: string }[]> {
  return unwrap(await host.list()).seats.map((row) => ({ seat: row.seat }));
}

describe("seatRename on a running seat", () => {
  test("lists it by its new name, answers to both names, and its own token says the new one", async () => {
    const daemon = await cleanups.startDaemon();
    const spawned = unwrap(await daemon.host.spawn({ seat: LAUNCHED, provider: "claude" }));
    const renamed = unwrap(await daemon.host.seatRename(LAUNCHED, RENAMED));
    expect(renamed).toEqual({ seat: RENAMED, from: LAUNCHED, launchedAs: LAUNCHED, isSessionNamed: false });
    expect(await listedRows(daemon.host)).toEqual([{ seat: RENAMED }]);
    // A reply names the seat as the call did, so a caller that matches it to its own name keeps working.
    expect(unwrap(await daemon.host.status(RENAMED)).seat).toBe(RENAMED);
    expect(unwrap(await daemon.host.status(LAUNCHED)).seat).toBe(LAUNCHED);
    expect(unwrap(await daemon.host.subscribe(RENAMED)).seat).toBe(RENAMED);
    const seat = await daemon.connect(spawned.token);
    expect(unwrap(await seat.whoami()).seat).toBe(RENAMED);
    seat.close();
    unwrap(await daemon.host.sendMessage({ seat: LAUNCHED, text: "the old name still reaches it" }));

    // The old name still addresses this seat, so neither name is free for another one.
    unwrap(await daemon.host.spawn({ seat: "lab-2", provider: "claude" }));
    expect(refusalOf(await daemon.host.seatRename("lab-2", RENAMED)).error).toBe("DECLARATION_EXISTS");
    expect(refusalOf(await daemon.host.seatRename("lab-2", LAUNCHED)).error).toBe("DECLARATION_EXISTS");
    expect(refusalOf(await daemon.host.seatRename("ghost", "anything")).error).toBe("UNKNOWN_SEAT");
    expect(refusalOf(await daemon.host.spawn({ seat: RENAMED, provider: "claude" })).error).toBe(
      "SPAWN_FAILED",
    );
    expect(refusalOf(await daemon.host.spawn({ seat: LAUNCHED, provider: "claude" })).error).toBe(
      "SPAWN_FAILED",
    );
  });

  test("renamed back to its launched name by its run's id, it is answered by that name and not the id", async () => {
    const daemon = await cleanups.startDaemon();
    const { episode } = unwrap(await daemon.host.spawn({ seat: LAUNCHED, provider: "claude" }));
    if (episode === undefined) {
      throw new Error("the spawn named no run");
    }
    unwrap(await daemon.host.seatRename(LAUNCHED, RENAMED));
    expect(unwrap(await daemon.host.seatRename(episode, LAUNCHED))).toMatchObject({
      seat: LAUNCHED,
      from: RENAMED,
      launchedAs: LAUNCHED,
    });
    expect(await listedRows(daemon.host)).toEqual([{ seat: LAUNCHED }]);
  });
});

describe("seatRename on a declared seat", () => {
  test("a declared seat's next episode runs under its new name, and a declared seat that is not running is renamed in its declaration", async () => {
    const scene = await world.newScene();
    const daemon = await world.boot(scene.home, { scriptFor: scriptOf(["ok\r\n"]) });
    unwrap(await daemon.host.declare({ seat: "builder-a", provider: "claude", workDir: scene.workDir }));
    unwrap(await drive(daemon.root, daemon.host.start({ seat: "builder-a" })));
    expect(lastSpecOf(daemon.recording, "builder-a").args.slice(-2)).toEqual(["--name", "builder-a"]);
    unwrap(await daemon.host.seatRename("builder-a", "builder-x"));
    unwrap(await drive(daemon.root, daemon.host.stop("builder-x")));
    await awaitValue(
      daemon,
      async () => {
        if (unwrap(await daemon.host.alive("builder-a")).isAlive) {
          return;
        }
        return true;
      },
      { what: "the renamed seat's process gone" },
    );
    unwrap(await drive(daemon.root, daemon.host.start({ seat: "builder-x" })));
    const next = lastSpecOf(daemon.recording, "builder-x");
    expect(next.env.SEATD_SEAT).toBe("builder-x");
    expect(next.args.slice(-2)).toEqual(["--name", "builder-x"]);
    // Its declaration moved to the new name, so the old one declares nothing now.
    expect((await daemon.host.start({ seat: "builder-a" })).ok).toBe(false);

    unwrap(await daemon.host.declare({ seat: "idle", provider: "claude", workDir: scene.workDir }));
    expect(unwrap(await daemon.host.seatRename("idle", "idle-two"))).toMatchObject({ seat: "idle-two" });
    unwrap(await drive(daemon.root, daemon.host.start({ seat: "idle-two" })));
    expect(lastSpecOf(daemon.recording, "idle-two").env.SEATD_SEAT).toBe("idle-two");
  });
});

describe("a renamed seat taken over from the terminal holder", () => {
  test("the next daemon calls it by its new name and still answers to the one its process carries", async () => {
    const home = await holders.freshHome();
    const holder = memoryHolder();
    const first = await holders.bootOver(home, holder);
    const spawned = unwrap(await first.host.spawn({ seat: LAUNCHED, provider: "claude" }));
    unwrap(await first.host.seatRename(LAUNCHED, RENAMED));
    expect(await first.stop()).toBe(0);
    const second = await holders.bootOver(home, holder);
    expect(await listedRows(second.host)).toEqual([{ seat: RENAMED }]);
    expect(unwrap(await second.host.status(LAUNCHED)).process.pid).toBe(spawned.pid);
    const seat = await second.connect(spawned.token);
    expect(unwrap(await seat.whoami()).seat).toBe(RENAMED);
    seat.close();
  });
});

/**
 * A Claude Code seat resumed into its declared session, whose transcript holds a turn, whatever `before` adds,
 * and whose launch carries `extraArgs` as its starter gave them.
 */
async function resumedClaudeSeat(
  before = "",
  extraArgs: readonly string[] = [],
): Promise<{ daemon: FleetDaemon; scene: FleetScene; transcript: string }> {
  const scene = await world.newScene();
  const daemon = await world.boot(scene.home, {
    scriptFor: scriptOf(["ok\r\n"]),
    transcriptHomeDir: scene.transcriptHome,
    storage: "sqlite-file",
  });
  const transcript = await seededTranscript(scene, before);
  unwrap(
    await daemon.host.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: scene.workDir,
      harnessSessionId: BUILDER_SESSION,
      extraArgs,
    }),
  );
  unwrap(await drive(daemon.root, daemon.host.resume("builder-a")));
  return { daemon, scene, transcript };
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

describe("a Claude Code seat's session name", () => {
  test("a resume names the session after the seat, and a rename writes the new name into its transcript", async () => {
    const { daemon, transcript } = await resumedClaudeSeat();
    const { args } = lastSpecOf(daemon.recording, "builder-a");
    expect(args).toEqual([...RESUME_ARGS, "--name", "builder-a"]);
    const renamed = unwrap(await daemon.host.seatRename("builder-a", "builder-composer"));
    expect(renamed.isSessionNamed).toBe(true);
    expect(await Bun.file(transcript).text()).toEndWith(customTitle("builder-composer"));
  });

  test("a resume respects a person's latest title and follows their next rename", async () => {
    const { daemon, transcript } = await resumedClaudeSeat(
      `${customTitle("builder-a")}${customTitle("Composer fix")}`,
    );
    expect(lastSpecOf(daemon.recording, "builder-a").args).toEqual(RESUME_ARGS);
    await appendTo(transcript, customTitle("Second thought"));
    const renamed = await awaitValue(
      daemon,
      async () => (await listedRows(daemon.host)).find((row) => row.seat === "work-second-thought"),
      { what: "the seat renamed after the record's newest title" },
    );
    expect(renamed.seat).toBe("work-second-thought");
  });

  test("a resume into a session whose newest name is the seat's own names it after the seat again", async () => {
    const { daemon } = await resumedClaudeSeat(`${customTitle("Composer fix")}${customTitle("builder-a")}`);
    expect(lastSpecOf(daemon.recording, "builder-a").args.slice(-2)).toEqual(["--name", "builder-a"]);
  });

  test("a person's /rename renames the seat by the standard; Claude's own ai-title never does", async () => {
    const { daemon, transcript } = await resumedClaudeSeat();
    const aiTitle = { type: "ai-title", aiTitle: "Fix the composer", sessionId: BUILDER_SESSION };
    await appendTo(transcript, `${JSON.stringify(aiTitle)}\n`);
    // Past two of the 2 s reads of every running seat's session name.
    daemon.root.clock.advance(TWO_NAME_READS_MS);
    await Bun.sleep(REAL_SETTLE_MS);
    expect(await listedRows(daemon.host)).toEqual([{ seat: "builder-a" }]);

    await appendTo(transcript, customTitle("Composer fix"));
    // The seat works in `work`, outside any repository, so the folder names its project.
    const renamed = await awaitValue(
      daemon,
      async () => (await listedRows(daemon.host)).find((row) => row.seat === "work-composer-fix"),
      { what: "the seat named after its session" },
    );
    expect(renamed.seat).toBe("work-composer-fix");
    // The person's own wording stays as they wrote it: nothing is written back.
    expect(await Bun.file(transcript).text()).toEndWith(customTitle("Composer fix"));
    expect(unwrap(await daemon.host.status("builder-a")).seat).toBe("builder-a");
  });
});

test("a person's /rename to a name another seat is declared under is counted past it", async () => {
  const { daemon, scene, transcript } = await resumedClaudeSeat();
  unwrap(
    await daemon.host.declare({ seat: "work-composer-fix", provider: "claude", workDir: scene.workDir }),
  );
  await appendTo(transcript, customTitle("Composer fix"));
  const renamed = await awaitValue(
    daemon,
    async () => (await listedRows(daemon.host)).find((row) => row.seat !== "builder-a"),
    { what: "the seat named after its session" },
  );
  expect(renamed.seat).toBe("work-composer-fix-2");
});

describe("the name a launch's own arguments set", () => {
  test("the launch's own title leaves the seat alone until a person changes it", async () => {
    const { daemon, transcript } = await resumedClaudeSeat(customTitle("lab"), ["-n", "lab"]);
    // The starter's own flag names the session, so seatd adds none of its own.
    const { args } = lastSpecOf(daemon.recording, "builder-a");
    expect(args).toContain("-n");
    expect(args).toContain("lab");
    expect(args).not.toContain("--name");
    daemon.root.clock.advance(TWO_NAME_READS_MS);
    await Bun.sleep(REAL_SETTLE_MS);
    expect(await listedRows(daemon.host)).toEqual([{ seat: "builder-a" }]);

    await appendTo(transcript, customTitle("Composer fix"));
    const renamed = await awaitValue(
      daemon,
      async () => (await listedRows(daemon.host)).find((row) => row.seat === "work-composer-fix"),
      { what: "the seat renamed after the person's title" },
    );
    expect(renamed.seat).toBe("work-composer-fix");
  });
});
