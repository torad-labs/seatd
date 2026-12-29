import { expect, test } from "@seatd/host/_seated-tests";
import { inbox, register } from "#adapters/transcripts/_message-channel-files.ts";
import { hostObserver } from "#adapters/transcripts/_process-scope-fixtures.ts";
import {
  claudeTranscriptPath,
  withAsyncHome,
  writeFile,
} from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { holdRollouts } from "#adapters/transcripts/_transcript-rollouts.ts";
import type { createProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import type { ChannelMessage, MessageChannelOutcome } from "#features/messaging/message-channel.port.ts";
import {
  bindWanted,
  type MessageChannelWorld,
  OWNED_ROOT_KEY,
  ownedRootMessaging,
  withMessageChannelWorld,
} from "./_message-channel-fixtures.ts";

const DUPLICATE_WINDOW_MS = 30_000;
const INTERVAL_MS = 2000;

function message(world: MessageChannelWorld): ChannelMessage {
  const text = "host: only the selected native recipient receives this message";
  return { recipient: world.seat, messageId: "bound-message", text, session: undefined };
}

async function deliver(world: MessageChannelWorld): Promise<MessageChannelOutcome> {
  const prepared = world.channel.prepare(message(world), 0);
  if (prepared.kind === "ready") {
    return await prepared.send();
  }
  if (prepared.kind === "refused") {
    return prepared;
  }
  throw new Error("unexpected deferred test delivery");
}

test.each(["known", "bound"] as const)(
  "delivers to the %s session when another native registration shares its seat scope",
  async (state) => {
    await withMessageChannelWorld(state, async (world) => {
      expect(world.sessions.inspectSession(world.seat).state).toBe(state);
      expect(await deliver(world)).toEqual({ kind: "sent" });
      await world.wanted.received;
      expect(world.wanted.frames.join("")).toContain("only the selected native recipient");
      expect(world.other.frames).toEqual([]);
    });
  },
);

test.each(["missing", "replaced"] as const)(
  "a %s bound transcript never redirects its message to the remaining registration",
  async (change) => {
    await withMessageChannelWorld("bound", async (world) => {
      world.removeWantedRegistration();
      world.invalidateTranscript(change);
      expect(world.sessions.inspectSession(world.seat).state).toBe("unknown");
      expect(world.sessions.locate(world.seat)).toBeUndefined();
      expect(await deliver(world)).toMatchObject({ kind: "refused" });
      expect(world.other.frames).toEqual([]);
      expect(world.wanted.frames).toEqual([]);
    });
  },
);

test("pacing precedes observation and a transient miss retries only to the original bound seat", async () => {
  await withMessageChannelWorld("bound", async (world) => {
    world.pacing.duplicateWindowMs = DUPLICATE_WINDOW_MS;
    world.setObservationMissing(true);
    expect(world.channel.prepare(message(world), 0)).toEqual({
      kind: "deferred",
      retryAt: DUPLICATE_WINDOW_MS,
    });
    world.advance(DUPLICATE_WINDOW_MS);
    expect(world.channel.prepare(message(world), 1)).toEqual({ kind: "deferred" });
    expect(await deliver(world)).toMatchObject({ kind: "refused", retryable: true });
    expect(world.wanted.frames).toEqual([]);
    expect(world.other.frames).toEqual([]);
    world.setObservationMissing(false);
    expect(await deliver(world)).toEqual({ kind: "sent" });
    await world.wanted.received;
    expect(world.other.frames).toEqual([]);
  });
});

test("an unbound session can use its unique native registration without a transcript descriptor", async () => {
  await withMessageChannelWorld("none", async (world) => {
    world.removeOtherRegistration();
    expect(world.sessions.inspectSession(world.seat).state).toBe("none");
    expect(await deliver(world)).toEqual({ kind: "sent" });
    await world.wanted.received;
    expect(world.wanted.frames.join("")).toContain("only the selected native recipient");
    expect(world.other.frames).toEqual([]);
  });
});

test("native reservations enforce configured pacing and outstanding limits before opening sockets", async () => {
  await withMessageChannelWorld("known", async (world) => {
    world.pacing.duplicateWindowMs = DUPLICATE_WINDOW_MS;
    world.pacing.minIntervalMs = INTERVAL_MS;
    expect(world.channel.prepare(message(world), 0).kind).toBe("deferred");
    world.advance(DUPLICATE_WINDOW_MS);
    expect(world.channel.prepare(message(world), 1).kind).toBe("deferred");
    expect(world.wanted.frames).toEqual([]);
    const prepared = world.channel.prepare(message(world), 0);
    expect(prepared.kind).toBe("ready");
    if (prepared.kind !== "ready") {
      throw new Error("expected ready native message");
    }
    expect(await prepared.send()).toEqual({ kind: "sent" });
    await world.wanted.received;
    expect(world.channel.prepare({ ...message(world), text: "different message" }, 0).kind).toBe("deferred");
    world.advance(INTERVAL_MS);
    expect(world.channel.prepare(message(world), 0).kind).toBe("deferred");
    world.advance(DUPLICATE_WINDOW_MS - INTERVAL_MS);
    expect(world.channel.prepare(message(world), 0).kind).toBe("ready");
    expect(world.other.frames).toEqual([]);
  });
});

test("a reservation never changes recipient when the binding changes before sending", async () => {
  await withMessageChannelWorld("known", async (world) => {
    const prepared = world.channel.prepare(message(world), 0);
    if (prepared.kind !== "ready") {
      throw new Error("expected ready native message");
    }
    bindWanted(world.sessions, world.seat);
    world.invalidateTranscript("missing");
    expect(await prepared.send()).toMatchObject({ kind: "refused" });
    expect(world.wanted.frames).toEqual([]);
    expect(world.other.frames).toEqual([]);
  });
});

test("a binding invalidated while connecting refuses before any native frame is written", async () => {
  await withMessageChannelWorld("known", async (world) => {
    const sending = deliver(world);
    bindWanted(world.sessions, world.seat);
    world.invalidateTranscript("missing");
    expect(await sending).toMatchObject({ kind: "refused" });
    expect(world.other.frames).toEqual([]);
    expect(world.wanted.frames).toEqual([]);
  });
});

const OBSERVATION_TIMEOUT_MS = 1000;
const OWNED_SESSION = "owned-wrapper-session";
const OWNED_SOCKET = "owned-wrapper.sock";
const OWNED_MESSAGE = "the owned root receives this native message";

async function wrapperChildPid(
  observer: ReturnType<typeof createProcessObserver>,
  process: { readonly pid: number },
): Promise<number> {
  const deadline = Date.now() + OBSERVATION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const observation = observer.observe(process, { isFresh: true });
    if (observation.kind === "known") {
      const leader = observation.processes.find((candidate) => candidate.pid === process.pid);
      const [child] = leader?.children ?? [];
      if (leader?.children.length === 1 && child !== undefined) {
        return child;
      }
    }
    await Bun.sleep(1);
  }
  throw new Error("wrapper child did not become observable");
}

interface OwnedRootEvidence {
  readonly isReceived: boolean;
  readonly outcome: MessageChannelOutcome;
  readonly isTranscript: boolean;
}

async function verifyOwnedRoot(home: string): Promise<OwnedRootEvidence> {
  const launchRoot = `${home}/launch-root`;
  const harnessRoot = `${home}/harness-root`;
  const expectedTranscript = claudeTranscriptPath(harnessRoot, home, OWNED_SESSION);
  writeFile(expectedTranscript, "");
  await using wrapper = await holdRollouts([], [], {
    isWrapped: true,
    environment: { [OWNED_ROOT_KEY]: launchRoot },
    childEnvironment: { [OWNED_ROOT_KEY]: harnessRoot },
  });
  const observer = hostObserver();
  const childPid = await wrapperChildPid(observer, wrapper.process);
  const receiver = inbox(`${home}/${OWNED_SOCKET}`);
  try {
    register(`${harnessRoot}/.claude/sessions`, childPid, OWNED_SESSION, `${home}/${OWNED_SOCKET}`);
    const world = ownedRootMessaging(
      { home, observer, process: wrapper.process, launchRoot },
      {
        seat: "owned-wrapper",
        provider: "configured-wrapper",
        sessionId: OWNED_SESSION,
        pidField: "pid",
        procStartField: "procStart",
      },
    );
    const transcript = world.sessions.locate(world.seat)?.path === expectedTranscript;

    const prepared = world.channel.prepare(
      {
        recipient: world.seat,
        messageId: "owned-wrapper-message",
        text: OWNED_MESSAGE,
        session: undefined,
      },
      0,
    );
    if (prepared.kind !== "ready" || prepared.target.sessionId !== OWNED_SESSION) {
      throw new Error("native messaging did not use the transcript's owned root");
    }
    const outcome = await prepared.send();
    await receiver.received;
    return {
      isTranscript: transcript,
      outcome,
      isReceived: receiver.frames.join("").includes(OWNED_MESSAGE),
    };
  } finally {
    receiver.server.stop(true);
  }
}

test("transcript inspection and native messaging retain a wrapper-child root without an open transcript", async () => {
  let evidence: OwnedRootEvidence | undefined;
  await withAsyncHome(async (home) => {
    evidence = await verifyOwnedRoot(home);
  });
  expect(evidence).toEqual({ isTranscript: true, outcome: { kind: "sent" }, isReceived: true });
});
