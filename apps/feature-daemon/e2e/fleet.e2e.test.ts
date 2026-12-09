import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { awaitDelivery } from "./_awaits.ts";
import {
  ACTUATED_OR_TERMINAL,
  absolute,
  advanceTo,
  appendTo,
  createFleetWorld,
  DELIVERY_SCRIPT,
  FAST_TEST_TIMEOUT_MS,
  FIRST_SIM_PID,
  type FleetDaemon,
  type FleetScene,
  NEIGHBOUR_SESSION,
  SLOW_TEST_TIMEOUT_MS,
  TERMINAL_STATES,
  UUID_SHAPE,
  userTurn,
  WAKE_TURN,
} from "./_fleet.ts";
import {
  claudeTranscriptPath,
  lastSpecOf,
  pinnedSessionOf,
  refusalOf,
  scriptOf,
  unwrap,
} from "./_harness.ts";

/**
 * declare, start and sendMessage down to the seat's terminal, through the real socket and the
 * daemon's own composition root: the declaration becomes the spec, the wake and the message reach
 * the seat, and the transcript confirms the delivery.
 */

/** How far the manual clock runs while a neighbour's transcript is the only one that names the turn. */
const NEIGHBOUR_WAIT_MS = 5000;

const world = createFleetWorld();
afterEach(world.runAll);

type Declaration = Parameters<SeatdClient["declare"]>[0];

/** A claude seat with a model and one extra argument, declared in the folder. */
function builderIn(workDir: string): Declaration {
  return { seat: "builder-a", provider: "claude", workDir, model: "test-model", extraArgs: ["--flag-one"] };
}

interface BuilderWorld {
  readonly daemon: FleetDaemon;
  readonly scene: FleetScene;
}

/**
 * A daemon over a real database file and the folders its transcripts live in, with nothing declared yet. Its
 * seats play `script`, which delivers a message by default.
 */
async function bootBuilderWorld(script: readonly string[] = DELIVERY_SCRIPT): Promise<BuilderWorld> {
  const scene = await world.newScene();
  const daemon = await world.boot(scene.home, {
    scriptFor: scriptOf(script),
    transcriptHomeDir: scene.transcriptHome,
    storage: "sqlite-file",
  });
  return { daemon, scene };
}

/** The builder, declared and started. */
async function startBuilder(): Promise<BuilderWorld> {
  const built = await bootBuilderWorld();
  unwrap(await built.daemon.host.declare(builderIn(built.scene.workDir)));
  unwrap(await built.daemon.host.start({ seat: "builder-a" }));
  return built;
}

async function screenOf(daemon: FleetDaemon, seat: string): Promise<string> {
  const screen = unwrap(await daemon.host.readScreen(seat));
  if ("frame" in screen) {
    return screen.frame;
  }
  return "";
}

describe("a declaration becomes the seat that starts", () => {
  test(
    "declaring a seat twice stores it, then updates it",
    async () => {
      const { daemon, scene } = await bootBuilderWorld();

      const first = unwrap(await daemon.host.declare(builderIn(scene.workDir)));
      const second = unwrap(await daemon.host.declare(builderIn(scene.workDir)));

      expect(first).toEqual({ seat: "builder-a", isUpdated: false });
      expect(second).toEqual({ seat: "builder-a", isUpdated: true });
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "the declaration reaches the PTY edge as the spec of the process, and the wake is typed once",
    async () => {
      // The seat answers its wake and keeps the answer on its screen, which no message could be pasted over.
      const { daemon, scene } = await bootBuilderWorld(["ok\r\n"]);
      unwrap(await daemon.host.declare(builderIn(scene.workDir)));

      const started = unwrap(await daemon.host.start({ seat: "builder-a" }));
      expect(started.seat).toBe("builder-a");
      expect(started.pid).toBeGreaterThanOrEqual(FIRST_SIM_PID);
      expect(started.token.length).toBeGreaterThan(0);
      expect(started.isWakeSent).toBe(true);

      // The provider's binary, the working folder, the stored args and model, and the seat's own name. The
      // declared model and effort are flags ahead of the declared args, so the seat runs what was declared.
      // A fresh claude start is pinned to a new session after them, so its transcript is its own.
      const spec = lastSpecOf(daemon.recording, "builder-a");
      const pinned = pinnedSessionOf(spec);
      expect(pinned).toMatch(UUID_SHAPE);
      expect(spec.executable).toBe(absolute(`${scene.home.providerBinDir}/claude`));
      expect(spec.cwd).toBe(absolute(scene.workDir));
      const declaredArgs = ["--model", "test-model", "--effort", "high", "--flag-one"];
      expect(spec.args).toEqual([...declaredArgs, "--session-id", pinned, "--name", "builder-a"]);
      expect(spec.env.TORAD_SEAT_MODEL).toBe("test-model");
      expect(spec.env.HOME).toBe(scene.transcriptHome);

      // The wake is typed once, and the sim answered it.
      expect(daemon.recording.typedInto("builder-a")).toEqual([WAKE_TURN]);
      expect(await screenOf(daemon, "builder-a")).toContain("ok");
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("a message sent to a started seat", () => {
  test(
    "reaches the seat's terminal once, with the caller's newline collapsed",
    async () => {
      const { daemon } = await startBuilder();

      const queued = unwrap(await daemon.host.sendMessage({ seat: "builder-a", text: "hello\n   builder" }));
      expect(queued.state).toBe("queued");

      const actuated = await awaitDelivery(daemon, queued.messageId, { states: ACTUATED_OR_TERMINAL });
      expect(actuated.state).toBe("actuated");
      expect(actuated.attempts).toBe(1);
      const typed = daemon.recording.typedInto("builder-a").join("");
      expect(typed.split("host: hello builder").length - 1).toBe(1);
      expect(
        daemon.recording.typedInto("builder-a").filter((chunk) => chunk.includes("lifecycle wake")),
      ).toHaveLength(1);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("a delivery's confirmation", () => {
  test(
    "comes from the pinned session's transcript, never from a neighbour's newer one",
    async () => {
      const { daemon, scene } = await startBuilder();
      const { transcriptHome, workDir } = scene;
      const pinned = pinnedSessionOf(lastSpecOf(daemon.recording, "builder-a"));
      // The harness writes the pinned session's transcript. Another seat in the same checkout writes
      // its own session's transcript into the same folder.
      const transcript = claudeTranscriptPath({ transcriptHome, workDir, sessionId: pinned });
      const earlier = userTurn("an earlier note");
      await Bun.write(transcript, earlier);
      const neighbour = claudeTranscriptPath({ transcriptHome, workDir, sessionId: NEIGHBOUR_SESSION });
      await Bun.write(neighbour, userTurn("the neighbour's own note"));
      const queued = unwrap(await daemon.host.sendMessage({ seat: "builder-a", text: "hello\n   builder" }));
      await awaitDelivery(daemon, queued.messageId, { states: ACTUATED_OR_TERMINAL });

      // The same turn in a neighbour's newer transcript is not this seat's: only the pinned session's
      // file is read, so the row is still actuated after several pump looks.
      await appendTo(neighbour, userTurn("host: hello builder"));
      await advanceTo(daemon, daemon.root.clock.now() + NEIGHBOUR_WAIT_MS);
      expect(unwrap(await daemon.host.deliveryStatus(queued.messageId)).state).toBe("actuated");

      // It confirms once the harness writes the turn into the pinned session's transcript.
      await appendTo(transcript, userTurn("host: hello builder"));
      const confirmed = await awaitDelivery(daemon, queued.messageId, { states: TERMINAL_STATES });
      expect(confirmed.state).toBe("confirmed");
      expect(confirmed.sender).toBe("host");
      expect(confirmed.recipient).toBe("builder-a");
      expect(confirmed.text).toBe("host: hello builder");
      expect(confirmed.baselineBytes).toBe(new TextEncoder().encode(earlier).length);
      expect(confirmed.priorMatches).toBe(0);
      expect(confirmed.failureReason).toBeUndefined();
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("messages the daemon does not deliver", () => {
  test(
    "a repeat with the same idempotency key is the first message, not a second",
    async () => {
      const scene = await world.newScene();
      const daemon = await world.boot(scene.home, { scriptFor: scriptOf(DELIVERY_SCRIPT) });
      unwrap(await daemon.host.declare({ seat: "builder-a", provider: "claude", workDir: scene.workDir }));

      const send = (key: string): ReturnType<SeatdClient["sendMessage"]> =>
        daemon.host.sendMessage({ seat: "builder-a", text: "hello", idempotencyKey: key });
      const one = unwrap(await send("k1"));
      const again = unwrap(await send("k1"));
      const other = unwrap(await send("k2"));

      expect(again.messageId).toBe(one.messageId);
      expect(other.messageId).not.toBe(one.messageId);
    },
    FAST_TEST_TIMEOUT_MS,
  );

  test(
    "the explicit profiles policy never wakes a login shell and refuses message submission to it",
    async () => {
      const scene = await world.newScene();
      const daemon = await world.boot(scene.home, { scriptFor: scriptOf(DELIVERY_SCRIPT) });
      unwrap(await daemon.host.declare({ seat: "shell-a", provider: "/bin/bash", workDir: scene.workDir }));

      const started = unwrap(await daemon.host.start({ seat: "shell-a" }));
      expect(started.isWakeSent).toBe(false);
      expect(lastSpecOf(daemon.recording, "shell-a").executable).toBe(absolute("/bin/bash"));

      const queued = unwrap(await daemon.host.sendMessage({ seat: "shell-a", text: "ls" }));
      const row = await awaitDelivery(daemon, queued.messageId, { states: TERMINAL_STATES });

      expect(row.state).toBe("failed");
      expect(row.failureReason).toBe("shell seat: submit types and executes");
      // Typing into a bash prompt executes it, so nothing was typed at all.
      expect(daemon.recording.typedInto("shell-a")).toEqual([]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("a message id", () => {
  test(
    "the outbox never issued is refused",
    async () => {
      const home = await world.newHome();
      const daemon = await world.boot(home, { scriptFor: scriptOf([]) });

      const refused = refusalOf(await daemon.host.deliveryStatus("no-such-message"));

      expect(refused.error).toBe("BACKEND_DENIED");
      expect(refused.reason).toContain("unknown message id");
    },
    FAST_TEST_TIMEOUT_MS,
  );
});
