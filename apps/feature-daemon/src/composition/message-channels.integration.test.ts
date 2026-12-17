import { expect, test } from "@seatd/host/_seated-tests";
import { hostPidDomain, inbox, register } from "#adapters/transcripts/_message-channel-files.ts";
import { hostObserver } from "#adapters/transcripts/_process-scope-fixtures.ts";
import {
  claudeTranscriptPath,
  seatNamed,
  withAsyncHome,
  writeFile,
} from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { holdRollouts } from "#adapters/transcripts/_transcript-rollouts.ts";
import type { createProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type {
  ChannelMessage,
  MessageChannel,
  MessageChannelOutcome,
} from "#features/messaging/message-channel.port.ts";
import { createSessionBindingRepositoryMemory } from "#features/sessions/session-binding.repository.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  bindWanted,
  claudeStartForms,
  type MessageChannelWorld,
  withMessageChannelWorld,
} from "./_message-channel-fixtures.ts";
import { createMessageChannels } from "./message-channels.ts";

const DUPLICATE_WINDOW_MS = 30_000;
const INTERVAL_MS = 2000;

function message(world: MessageChannelWorld): ChannelMessage {
  const text = "host: only the selected native recipient receives this message";
  return { recipient: world.seat, sender: "host", messageId: "bound-message", text, session: undefined };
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

test("a transient bound-seat observation miss is retryable and never redirects to its neighbor", async () => {
  await withMessageChannelWorld("bound", async (world) => {
    world.setObservationMissing(true);
    expect(await deliver(world)).toMatchObject({ kind: "refused", retryable: true });
    expect(world.wanted.frames).toEqual([]);
    expect(world.other.frames).toEqual([]);
    world.setObservationMissing(false);
    expect(await deliver(world)).toEqual({ kind: "sent" });
    await world.wanted.received;
    expect(world.other.frames).toEqual([]);
  });
});

test("cold start and outstanding capacity defer without requiring a fresh process observation", async () => {
  await withMessageChannelWorld("bound", (world) => {
    world.pacing.duplicateWindowMs = DUPLICATE_WINDOW_MS;
    world.setObservationMissing(true);
    expect(world.channel.prepare(message(world), 0)).toEqual({ kind: "deferred" });
    world.advance(DUPLICATE_WINDOW_MS);
    expect(world.channel.prepare(message(world), 1)).toEqual({ kind: "deferred" });
    expect(world.channel.prepare(message(world), 0)).toMatchObject({ kind: "refused", retryable: true });
    expect(world.wanted.frames).toEqual([]);
    expect(world.other.frames).toEqual([]);
    return Promise.resolve();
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
    expect(await prepared.send()).toMatchObject({ kind: "refused" });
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
const OWNED_ROOT_KEY = "SEATD_TEST_ROOT";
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

function ownedRootMessaging(
  home: string,
  observer: ReturnType<typeof createProcessObserver>,
  process: { readonly pid: number; readonly startedAtMs: number },
  launchRoot: string,
): {
  readonly channel: MessageChannel;
  readonly seat: SeatName;
  readonly sessions: ReturnType<typeof createTranscriptAdapter>;
} {
  const template = `\${${OWNED_ROOT_KEY}}`;
  const layout = {
    format: "processRecords" as const,
    recordsDir: `${template}/.claude/sessions`,
    projectsDir: `${template}/.claude/projects`,
    pidField: "pid",
    procStartField: "procStart",
    procStartForms: claudeStartForms(),
  };
  const seat = seatNamed("owned-wrapper");
  const sessions = createTranscriptAdapter({
    homeDir: home,
    processObserver: observer,
    sessionBindings: createSessionBindingRepositoryMemory(),
    getDeclaration: () => ({
      provider: "configured-wrapper",
      workDir: home,
      harnessSessionId: OWNED_SESSION,
    }),
    layoutOf: () => layout,
    getLaunchEnv: () => ({ [OWNED_ROOT_KEY]: launchRoot }),
    getProcess: () => process,
    listSeatProcesses: () => [],
  });
  const pacing = { minIntervalMs: 1, duplicateWindowMs: 0, maxOutstanding: 1 };
  const channel = createMessageChannels({
    clock: { now: () => 0 },
    homeDir: home,
    observer,
    pidDomain: hostPidDomain(),
    sessions,
    isPipeSeat: () => true,
    processOf: () => process,
    envOf: () => ({ [OWNED_ROOT_KEY]: launchRoot }),
    harnessOf: () => ({
      ...builtInProfileOf("claude"),
      transcripts: layout,
      messagePacing: pacing,
    }),
  });
  return { channel, seat, sessions };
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
    const world = ownedRootMessaging(home, observer, wrapper.process, launchRoot);
    const transcript = world.sessions.locate(world.seat)?.path === expectedTranscript;

    const prepared = world.channel.prepare(
      {
        recipient: world.seat,
        sender: "host",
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
