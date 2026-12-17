import { expect, test } from "bun:test";
import { hostPidDomain } from "#adapters/transcripts/_message-channel-files.ts";
import { hostObserver } from "#adapters/transcripts/_process-scope-fixtures.ts";
import {
  claudeTranscriptPath,
  seatNamed,
  withAsyncHome,
  writeFile,
} from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { holdRollouts } from "#adapters/transcripts/_transcript-rollouts.ts";
import { hasNativePeerReceipt } from "#adapters/transcripts/peer-receipt.policy.ts";
import { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import { createSessionBindingRepositoryMemory } from "#features/sessions/session-binding.repository.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  buildBridgeScene,
  COLD_START_ADVANCE_MS,
  SEAT_TOKEN,
  SESSION,
} from "./_message-channel-bridge-scene.ts";
import { episodeId } from "./_seats-fixtures.ts";
import { createMessageChannels } from "./message-channels.ts";

const HOME = "/nonexistent-home";
const PASTE_END = "\u001b[201~";
const MESSAGE_ID_KEY = "msg_id";
/** A message the research seat sends to the session the seat's process runs. */
const HELLO = { sender: "research", text: "research: hello", session: SESSION } as const;
/** A session of the seat other than the one its process runs, as one before it. */
const ANOTHER_SESSION = episodeId(2);

function channelsFor(
  pipes: readonly SeatName[],
  profile: HarnessProfile = builtInProfileOf("claude"),
): ReturnType<typeof createMessageChannels> {
  const observer = hostObserver();
  const sessions = createTranscriptAdapter({
    homeDir: HOME,
    processObserver: observer,
    sessionBindings: createSessionBindingRepositoryMemory(),
    getDeclaration: () => undefined,
    layoutOf: () => undefined,
    getLaunchEnv: () => ({}),
    getProcess: () => undefined,
    listSeatProcesses: () => [],
  });
  return createMessageChannels({
    clock: { now: () => 0 },
    homeDir: HOME,
    observer,
    pidDomain: hostPidDomain(),
    sessions,
    isPipeSeat: (seat: SeatName): boolean => pipes.includes(seat),
    processOf: () => undefined,
    envOf: () => ({}),
    harnessOf: (): HarnessProfile => profile,
  });
}

test("Claude's shipped inbox reaches a pipe seat, which has no terminal, and never a terminal seat, which is typed into", () => {
  const desktop = seatNamed("desktop-session");
  const terminal = seatNamed("terminal-session");
  const channels = channelsFor([desktop]);
  expect([channels.supports(desktop), channels.supports(terminal)]).toEqual([true, false]);
});

test("a pipe seat whose program's inbox is switched off in its profile refuses a message at the inbox", () => {
  const desktop = seatNamed("desktop-session");
  const channels = channelsFor([desktop], { ...builtInProfileOf("claude"), messageChannel: undefined });
  const message = {
    recipient: desktop,
    sender: "host",
    messageId: "message-1",
    text: "host: hello",
    session: undefined,
  };
  expect(channels.prepare(message, 0)).toEqual({
    kind: "refused",
    reason: "native inbox: the program's profile names none",
  });
});

test("verified seatd-pipe bridge delivers over real pipeInputs with peer-origin receipt even at zero turns, and refuses PASTE_END", async () => {
  await withAsyncHome(async (home) => {
    await using bridgeProc = await holdRollouts([]);
    const scene = buildBridgeScene({
      home,
      seat: seatNamed("acp-desktop"),
      process: bridgeProc.process,
      record: { sessionId: "sess-acp-zero-turn", bridge: "seatd-pipe" },
    });
    scene.clock.advance(COLD_START_ADVANCE_MS);
    const waitingAsk = scene.pipeInputs.take(scene.seat, { token: SEAT_TOKEN, written: undefined });

    const refusedPaste = scene.channels.prepare(
      { recipient: scene.seat, messageId: "msg-bad", ...HELLO, text: `bad ${PASTE_END}` },
      0,
    );
    expect(refusedPaste).toMatchObject({ kind: "refused" });
    expect("retryable" in refusedPaste).toBe(false);

    const prepared = scene.channels.prepare({ recipient: scene.seat, messageId: "msg-acp-1", ...HELLO }, 0);
    if (prepared.kind !== "ready") {
      throw new Error(`expected ready, got ${prepared.kind}`);
    }
    expect(prepared.target).toEqual({ sessionId: "sess-acp-zero-turn" });
    const sending = prepared.send();
    const taken = await waitingAsk;
    if (!taken.ok || taken.value === undefined) {
      throw new Error("expected launcher take to receive the pipeTurn line");
    }
    await scene.pipeInputs.take(scene.seat, {
      token: SEAT_TOKEN,
      written: taken.value.id,
      connectionLost: AbortSignal.abort(),
    });
    expect(await sending).toEqual({ kind: "sent" });

    const frame: unknown = JSON.parse(taken.value.line);
    expect(frame).toMatchObject({
      type: "user",
      priority: "next",
      origin: { kind: "peer", [MESSAGE_ID_KEY]: "msg-acp-1", verifiedPeerPid: scene.pid },
      message: {
        role: "user",
        content: '<cross-session-message from-name="seatd">\nresearch: hello\n</cross-session-message>',
      },
    });
    expect(hasNativePeerReceipt(frame, "msg-acp-1")).toBe(true);
    writeFile(claudeTranscriptPath(home, home, "sess-acp-zero-turn"), `${taken.value.line}\n`);
    expect(scene.sessions.inspectSession(scene.seat).sessionId).toBe("sess-acp-zero-turn");
  });
});

test("a message sent to another session of the bridge's pipe seat is refused at its input, and its launcher is handed nothing", async () => {
  await withAsyncHome(async (home) => {
    await using bridgeProc = await holdRollouts([]);
    const scene = buildBridgeScene({
      home,
      seat: seatNamed("acp-desktop"),
      process: bridgeProc.process,
      record: { sessionId: "sess-acp-another", bridge: "seatd-pipe" },
    });
    scene.clock.advance(COLD_START_ADVANCE_MS);
    const waitingAsk = scene.pipeInputs.take(scene.seat, { token: SEAT_TOKEN, written: undefined });
    const message = { recipient: scene.seat, messageId: "msg-another", ...HELLO, session: ANOTHER_SESSION };
    const prepared = scene.channels.prepare(message, 0);
    if (prepared.kind !== "ready") {
      throw new Error(`expected ready, got ${prepared.kind}`);
    }
    const sending = prepared.send();
    scene.clock.advance(PIPE_HOLD_MS);
    expect(await waitingAsk).toEqual({ ok: true, value: undefined });
    expect(await sending).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("another session of the seat"),
      retryable: true,
    });
  });
});

test("never falls back to pipeTurn for booting or incompatible plain Claude records without bridge marker", async () => {
  await withAsyncHome(async (home) => {
    await using plainProc = await holdRollouts([]);
    const scene = buildBridgeScene({
      home,
      seat: seatNamed("plain-claude"),
      process: plainProc.process,
      record: { sessionId: "sess-plain-booting" },
    });
    scene.clock.advance(COLD_START_ADVANCE_MS);
    await scene.pipeInputs.take(scene.seat, {
      token: SEAT_TOKEN,
      written: undefined,
      connectionLost: AbortSignal.abort(),
    });
    expect(
      scene.channels.prepare(
        {
          recipient: scene.seat,
          sender: "host",
          messageId: "msg-plain",
          text: "host: hi",
          session: SESSION,
        },
        0,
      ),
    ).toEqual({
      kind: "refused",
      reason: "native inbox registration is missing, stale or ambiguous",
      retryable: true,
    });
  });
});
