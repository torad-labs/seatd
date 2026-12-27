import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { awaitAlive } from "./_awaits.ts";
import {
  createFleetWorld,
  FAST_TEST_TIMEOUT_MS,
  type FleetDaemon,
  SLOW_TEST_TIMEOUT_MS,
  WAKE_TURN,
} from "./_fleet.ts";
import {
  createRecording,
  drive,
  lastSpecOf,
  pinnedSessionOf,
  type Recording,
  refusalOf,
  scriptOf,
  unwrap,
} from "./_harness.ts";

/**
 * stop, resume, restart and recover over a booted daemon, through the real socket, and several host
 * connections on one daemon.
 */

const world = createFleetWorld();
afterEach(world.runAll);

async function liveness(daemon: FleetDaemon, seat: string): Promise<boolean> {
  return unwrap(await daemon.host.alive(seat)).isAlive;
}

/** A daemon with the claude seat `builder-a` declared, with one extra argument, and not started. */
async function bootDeclaredBuilder(script: readonly string[]): Promise<FleetDaemon> {
  const scene = await world.newScene();
  const daemon = await world.boot(scene.home, { scriptFor: scriptOf(script) });
  unwrap(
    await daemon.host.declare({
      seat: "builder-a",
      provider: "claude",
      workDir: scene.workDir,
      extraArgs: ["--flag-one"],
    }),
  );
  return daemon;
}

describe("stop, resume and restart", () => {
  test(
    "stop ends the seat, resume starts it with the provider's resume argument, restart replaces a live one",
    async () => {
      const daemon = await bootDeclaredBuilder(["ok\r\n", "ok\r\n", "ok\r\n"]);
      const started = unwrap(await daemon.host.start({ seat: "builder-a" }));
      const pinned = pinnedSessionOf(lastSpecOf(daemon.recording, "builder-a"));

      // A live seat has nothing to start or resume.
      expect(refusalOf(await daemon.host.start({ seat: "builder-a" })).error).toBe("SPAWN_FAILED");
      expect(refusalOf(await daemon.host.resume("builder-a")).error).toBe("SPAWN_FAILED");

      const stopped = unwrap(await drive(daemon.root, daemon.host.stop("builder-a")));
      expect(stopped.isKilled).toBe(true);
      await awaitAlive(daemon, "builder-a", { isAlive: false });

      const resumed = unwrap(await drive(daemon.root, daemon.host.resume("builder-a")));
      expect(resumed.pid).not.toBe(started.pid);
      expect(resumed.isWakeSent).toBe(true);
      // A resume keeps the declared arguments and continues the session the start pinned, by id, never
      // whichever conversation in the shared folder is newest.
      expect(resumed.warnings).toEqual([]);
      expect(lastSpecOf(daemon.recording, "builder-a").args).toEqual([
        "--effort",
        "high",
        "--flag-one",
        "--resume",
        pinned,
        "--name",
        "builder-a",
      ]);

      // Restart kills the live seat, waits until it is gone, and starts it again. An explicit session
      // id is the one it resumes, and it becomes the seat's session for the next resume.
      const restarted = unwrap(await drive(daemon.root, daemon.host.restart("builder-a", "a-session")));
      expect(restarted.pid).not.toBe(resumed.pid);
      expect(restarted.isWakeSent).toBe(true);
      expect(restarted.warnings).toEqual([]);
      const resumeArgs = ["--effort", "high", "--flag-one", "--resume", "a-session", "--name", "builder-a"];
      expect(lastSpecOf(daemon.recording, "builder-a").args).toEqual(resumeArgs);
      expect(await liveness(daemon, "builder-a")).toBe(true);

      unwrap(await drive(daemon.root, daemon.host.restart("builder-a")));
      expect(lastSpecOf(daemon.recording, "builder-a").args).toEqual(resumeArgs);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("a start that is given a session id", () => {
  test(
    "start never resumes: a session id given to it is dropped, and the reply warns of it",
    async () => {
      const scene = await world.newScene();
      const daemon = await world.boot(scene.home, { scriptFor: scriptOf(["ok\r\n"]) });
      unwrap(await daemon.host.declare({ seat: "builder-a", provider: "claude", workDir: scene.workDir }));

      const started = unwrap(
        await daemon.host.start({ seat: "builder-a", resumeSessionId: "an-old-session" }),
      );

      expect(started.warnings).toEqual(["discardedSessionIdWarning"]);
      expect(started.isWakeSent).toBe(true);
      const spec = lastSpecOf(daemon.recording, "builder-a");
      expect(spec.args).toEqual([
        "--effort",
        "high",
        "--session-id",
        pinnedSessionOf(spec),
        "--name",
        "builder-a",
      ]);
      expect(spec.args).not.toContain("an-old-session");
    },
    FAST_TEST_TIMEOUT_MS,
  );
});

interface RestartedDaemon {
  readonly after: FleetDaemon;
  readonly recording: Recording;
  readonly messageId: string;
  /** The exit code of the daemon that was stopped. */
  readonly stoppedWith: number;
  /** The session builder-a's start pinned before the restart. */
  readonly pinned: string;
}

/**
 * How the first daemon ends: a graceful stop, after which the seats its drain stopped resume, or a crash,
 * after which none does (15-fleet-commands.md section 2.5).
 */
type Ending = "graceful" | "crash";

async function endDaemon(daemon: FleetDaemon, ending: Ending): Promise<number> {
  if (ending === "graceful") {
    return await daemon.stop();
  }
  daemon.host.close();
  daemon.root.signals.fail(new Error("e2e crash"));
  const code = await drive(daemon.root, daemon.exited);
  await daemon.root[Symbol.asyncDispose]();
  return code;
}

/**
 * Two declared seats, one started and sent a message, over a real database file; the daemon ends as
 * `ending` says and is booted again over the same home and recording.
 */
async function restartWithTwoDeclaredSeats(ending: Ending): Promise<RestartedDaemon> {
  const scene = await world.newScene();
  const { workDir } = scene;
  const recording = createRecording();
  // On a host that set `SEATD_RESUME_AFTER_DRAIN=on`: the seat a graceful stop ended resumes on its own.
  const options = {
    scriptFor: scriptOf(["ok\r\n"]),
    storage: "sqlite-file",
    recording,
    resumeAfterDrain: "on",
  } as const;
  const before = await world.boot(scene.home, options);
  unwrap(
    await before.host.declare({ seat: "builder-a", provider: "claude", workDir, extraArgs: ["--flag-one"] }),
  );
  unwrap(await before.host.declare({ seat: "builder-b", provider: "claude", workDir }));
  unwrap(await before.host.start({ seat: "builder-a" }));
  const pinned = pinnedSessionOf(lastSpecOf(recording, "builder-a"));
  const queued = unwrap(await before.host.sendMessage({ seat: "builder-a", text: "remember this" }));
  const stoppedWith = await endDaemon(before, ending);
  const after = await world.boot(scene.home, options);
  return { after, recording, messageId: queued.messageId, stoppedWith, pinned };
}

describe("recover after a graceful restart", () => {
  test(
    "after a graceful stop the started seat resumes on its own, recover starts the other, and the outbox row and both declarations survived",
    async () => {
      const { after, recording, messageId, stoppedWith, pinned } =
        await restartWithTwoDeclaredSeats("graceful");
      expect(stoppedWith).toBe(0);
      // The outbox row and both declarations survived the restart through the real database.
      const row = unwrap(await after.host.deliveryStatus(messageId));
      expect(row.text).toBe("host: remember this");
      expect(row.recipient).toBe("builder-a");

      // The seat the drain stopped resumes in the session its start pinned, without being asked.
      await awaitAlive(after, "builder-a", { isAlive: true });
      expect(lastSpecOf(recording, "builder-a").args).toEqual([
        "--effort",
        "high",
        "--flag-one",
        "--resume",
        pinned,
        "--name",
        "builder-a",
      ]);

      // Recover starts the declared seat that is not live, and only that one.
      const recovered = unwrap(await after.host.recover());
      expect(recovered.failed).toEqual([]);
      expect(recovered.recovered.map((started) => started.seat)).toEqual(["builder-b"]);
      expect(await liveness(after, "builder-a")).toBe(true);
      expect(await liveness(after, "builder-b")).toBe(true);

      // Nothing is left to recover once every declared seat is live.
      expect(unwrap(await after.host.recover()).recovered).toEqual([]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("recover after a crash", () => {
  test(
    "after a crash, a recovered seat is woken as a start wakes it, and is a fresh spawn pinned to a new session of its own",
    async () => {
      const { after, recording, stoppedWith, pinned } = await restartWithTwoDeclaredSeats("crash");
      expect(stoppedWith).toBe(1);

      const recovered = unwrap(await after.host.recover());

      // Each recovered seat is woken as a start wakes it, and the reply says the wake was sent.
      expect(recovered.recovered.map((started) => started.seat).sort()).toEqual(["builder-a", "builder-b"]);
      expect(recovered.recovered.map((started) => started.isWakeSent)).toEqual([true, true]);
      expect(recording.typedInto("builder-b")).toEqual([WAKE_TURN]);

      // A recovered seat is a fresh spawn from the row, never a resume, pinned to a new session of
      // its own, not the one it ran before the restart.
      const [, recoveredSpec, ...more] = recording.specs.filter(
        (spec) => spec.env.TORAD_SEAT === "builder-a",
      );
      if (recoveredSpec === undefined) {
        throw new Error("builder-a was not started again by recover");
      }
      expect(more).toEqual([]);
      const recoveredPin = pinnedSessionOf(recoveredSpec);
      expect(recoveredSpec.args).toEqual([
        "--effort",
        "high",
        "--flag-one",
        "--session-id",
        recoveredPin,
        "--name",
        "builder-a",
      ]);
      expect(recoveredPin).not.toBe(pinned);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("several host connections", () => {
  test(
    "many connections on the host token work at once, and closing one leaves the others",
    async () => {
      const daemon = await bootDeclaredBuilder(["ok\r\n"]);
      const started = unwrap(await daemon.host.start({ seat: "builder-a" }));
      const second = await daemon.connect();
      const third = await daemon.connect();

      const [fromFirst, fromSecond, fromThird] = await Promise.all([
        daemon.host.status("builder-a"),
        second.status("builder-a"),
        third.status("builder-a"),
      ]);
      expect(unwrap(fromFirst).process.pid).toBe(started.pid);
      expect(unwrap(fromSecond).process.pid).toBe(started.pid);
      expect(unwrap(fromThird).process.pid).toBe(started.pid);

      // One outbox serves them all: the same key from two connections is one message.
      const [sentByFirst, sentBySecond, other] = await Promise.all([
        daemon.host.sendMessage({ seat: "builder-a", text: "hello", idempotencyKey: "shared" }),
        second.sendMessage({ seat: "builder-a", text: "hello", idempotencyKey: "shared" }),
        third.sendMessage({ seat: "builder-a", text: "hello", idempotencyKey: "own" }),
      ]);
      expect(unwrap(sentBySecond).messageId).toBe(unwrap(sentByFirst).messageId);
      expect(unwrap(other).messageId).not.toBe(unwrap(sentByFirst).messageId);

      second.close();
      const stillThere = await third.status("builder-a");
      expect(unwrap(stillThere).process.pid).toBe(started.pid);
      expect((await daemon.host.status("builder-a")).ok).toBe(true);
      third.close();
    },
    FAST_TEST_TIMEOUT_MS,
  );
});
