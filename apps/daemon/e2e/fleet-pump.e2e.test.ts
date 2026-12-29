import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import { awaitDelivery, awaitValue } from "./_awaits.ts";
import {
  ACTUATED_OR_TERMINAL,
  acrossConfirmWindow,
  advanceSlices,
  createFleetWorld,
  DELIVERY_SCRIPT,
  type FleetDaemon,
  type FleetScene,
  SLOW_TEST_TIMEOUT_MS,
  UUID_SHAPE,
  WAKE_TURN,
} from "./_fleet.ts";
import { claudeTranscriptPath, drive, lastSpecOf, pinnedSessionOf, scriptOf, unwrap } from "./_harness.ts";

/**
 * The messaging pump's looks at the outbox on the manual clock: a delivery whose transcript nobody
 * writes, a quiesce that holds the pump back, and an outbox that goes away under a running daemon.
 */

/** Slices of the manual clock a quiesced daemon is watched for, and how long the outbox is away. */
const QUIESCED_SLICES = 500;
const OUTBOX_AWAY_SLICES = 1000;
/** How long a quiesce is given to answer while a submit it has to wait for is in flight. */
const QUIESCE_PATIENCE_MS = 200;

const world = createFleetWorld();
afterEach(world.runAll);

interface Actuated {
  readonly daemon: FleetDaemon;
  readonly actuated: Awaited<ReturnType<typeof awaitDelivery>>;
  readonly typed: string;
}

/**
 * Declares and starts a claude seat with the given args, whose transcript the sim never writes, sends it
 * one message, and waits until it is actuated.
 */
async function deliverToSeatWithNoTranscript(
  scene: FleetScene,
  extraArgs: readonly string[],
): Promise<Actuated> {
  const daemon = await world.boot(scene.home, {
    scriptFor: scriptOf(DELIVERY_SCRIPT),
    transcriptHomeDir: scene.transcriptHome,
  });
  const { workDir } = scene;
  unwrap(
    await daemon.host.declare({ seat: "builder-a", provider: "claude", workDir, extraArgs: [...extraArgs] }),
  );
  unwrap(await daemon.host.start({ seat: "builder-a" }));
  const queued = unwrap(await daemon.host.sendMessage({ seat: "builder-a", text: "hello builder" }));
  const actuated = await awaitDelivery(daemon, queued.messageId, { states: ACTUATED_OR_TERMINAL });
  return { daemon, actuated, typed: daemon.recording.typedInto("builder-a").join("") };
}

interface QueuedBuilderOptions {
  readonly script: readonly string[];
  readonly firstText: string;
  readonly storage: "memory" | "sqlite-file";
}

interface QueuedBuilder {
  readonly daemon: FleetDaemon;
  readonly scene: FleetScene;
  readonly queuedId: string;
}

/** A declared and started builder with one message queued, before the manual clock runs the dispatch turn. */
async function startBuilderWithQueuedMessage(options: QueuedBuilderOptions): Promise<QueuedBuilder> {
  const scene = await world.newScene();
  const daemon = await world.boot(scene.home, {
    scriptFor: scriptOf(options.script),
    storage: options.storage,
  });
  unwrap(await daemon.host.declare({ seat: "builder-a", provider: "claude", workDir: scene.workDir }));
  unwrap(await daemon.host.start({ seat: "builder-a" }));
  const queued = unwrap(await daemon.host.sendMessage({ seat: "builder-a", text: options.firstText }));
  return { daemon, scene, queuedId: queued.messageId };
}

async function withoutEvidence(
  extraArgs: readonly string[],
  baseline: number | undefined,
): Promise<Actuated & { scene: FleetScene }> {
  const scene = await world.newScene();
  const delivery = await deliverToSeatWithNoTranscript(scene, extraArgs);
  const { daemon, actuated, typed } = delivery;
  expect(actuated.state).toBe("actuated");
  expect(typed).toContain("host: hello builder");
  const { beforeEnd, afterEnd, windowEnd } = await acrossConfirmWindow(daemon, actuated);
  expect(actuated.baselineBytes).toBe(baseline);
  expect(beforeEnd.state).toBe("actuated");
  expect(afterEnd.state).toBe("unverifiable");
  expect(afterEnd.updatedAt).toBeGreaterThanOrEqual(windowEnd);
  expect(afterEnd.attempts).toBe(1);
  expect(afterEnd.baselineBytes).toBe(baseline);
  return { ...delivery, scene };
}

test(
  "a send without transcript evidence times out unverifiable with a zero baseline only for a pinned path",
  async () => {
    const { daemon, scene, actuated } = await withoutEvidence([], 0);
    const pinned = pinnedSessionOf(lastSpecOf(daemon.recording, "builder-a"));
    expect(pinned).toMatch(UUID_SHAPE);
    const { transcriptHome, workDir } = scene;
    const transcript = claudeTranscriptPath({ transcriptHome, workDir, sessionId: pinned });
    expect(await Bun.file(transcript).exists()).toBe(false);
    expect(actuated.priorMatches).toBe(0);

    // Declared to continue the newest conversation, the seat chooses its own session, so the daemon
    // pins none and nothing names the seat's transcript.
    const continued = await withoutEvidence(["--continue"], undefined);
    expect(lastSpecOf(continued.daemon.recording, "builder-a").args).toEqual([
      "--effort",
      "high",
      "--continue",
      "--name",
      "builder-a",
    ]);
  },
  SLOW_TEST_TIMEOUT_MS,
);

describe("a pump that waits for the daemon to be ready", () => {
  test(
    "a message queued before a quiesce is not typed into the seat while the daemon is quiesced",
    async () => {
      const { daemon } = await startBuilderWithQueuedMessage({
        script: DELIVERY_SCRIPT,
        firstText: "hello builder",
        storage: "memory",
      });

      // A drive would run the already queued dispatch timer before the quiesce request reached the server.
      expect(unwrap(await daemon.host.quiesce()).isQuiesced).toBe(true);
      await advanceSlices(daemon, QUIESCED_SLICES);

      expect(daemon.recording.typedInto("builder-a")).toEqual([WAKE_TURN]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("a quiesce while the pump is typing", () => {
  test(
    "a quiesce waits for the delivery the pump has begun, and the messages behind it are never typed",
    async () => {
      // The seat answers its wake with an empty line and never draws what is pasted. The first submit pastes into
      // the empty input and waits to see its text there, so it stays in flight for as long as the manual clock
      // stands still.
      const { daemon, queuedId } = await startBuilderWithQueuedMessage({
        script: ["\r\n"],
        firstText: "first-note",
        storage: "memory",
      });
      for (const text of ["second-note", "third-note"]) {
        unwrap(await daemon.host.sendMessage({ seat: "builder-a", text }));
      }
      const firstSubmit = async (): Promise<true | undefined> => {
        if (unwrap(await daemon.host.deliveryStatus(queuedId)).state === "actuating") {
          return true;
        }
        return undefined;
      };
      await awaitValue(daemon, firstSubmit, { what: "the first submit" });

      const quiescing = daemon.host.quiesce();
      const answeredAtOnce = await Promise.race([
        quiescing.then(() => true),
        Bun.sleep(QUIESCE_PATIENCE_MS).then(() => false),
      ]);
      expect(answeredAtOnce).toBe(false);

      expect(unwrap(await drive(daemon.root, quiescing)).isQuiesced).toBe(true);
      await advanceSlices(daemon, QUIESCED_SLICES);

      // The first row's loop ended without seeing its paste. The input was empty for the two behind it, so only the
      // quiesce held them back: the seat was sent its wake, the first message and no word of the others.
      const typed = daemon.recording.typedInto("builder-a");
      expect(typed[0]).toBe(WAKE_TURN);
      expect(typed.join("")).toContain("first-note");
      expect(typed.join("")).not.toContain("second-note");
      expect(typed.join("")).not.toContain("third-note");
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("a failing pump", () => {
  test(
    "a broken outbox is backed off from while the daemon keeps serving, and the delivery goes through once it is back",
    async () => {
      const { daemon, scene, queuedId } = await startBuilderWithQueuedMessage({
        script: DELIVERY_SCRIPT,
        firstText: "hello builder",
        storage: "sqlite-file",
      });

      // Take the outbox away under the running daemon, as a damaged file would.
      using damaged = openSeatdDatabase({ path: `${scene.home.rootDir}/seatd.db` });
      damaged.database.run("ALTER TABLE message_outbox RENAME TO message_outbox_away");
      await advanceSlices(daemon, OUTBOX_AWAY_SLICES);

      // Every look at the outbox since has thrown. The daemon is still up, still answers a verb that
      // does not touch the outbox, and has typed nothing into the seat but the wake.
      expect(await Promise.race([daemon.exited, Bun.sleep(1).then(() => undefined)])).toBeUndefined();
      const declared = unwrap(
        await daemon.host.declare({ seat: "builder-b", provider: "claude", workDir: scene.workDir }),
      );
      expect(declared).toEqual({ seat: "builder-b", isUpdated: false });
      expect(daemon.recording.typedInto("builder-a")).toEqual([WAKE_TURN]);

      // The outbox comes back, and the next look, at most the longest backoff away, delivers what was
      // waiting in it. With no transcript to confirm it, it ends unverifiable when its window does.
      damaged.database.run("ALTER TABLE message_outbox_away RENAME TO message_outbox");
      const actuated = await awaitDelivery(daemon, queuedId, { states: ACTUATED_OR_TERMINAL });
      expect(actuated.state).toBe("actuated");
      expect(daemon.recording.typedInto("builder-a").join("")).toContain("host: hello builder");
      const { afterEnd } = await acrossConfirmWindow(daemon, actuated);
      expect(afterEnd.state).toBe("unverifiable");
      expect(await daemon.stop()).toBe(0);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});
