import { expect, test } from "@seatd/host/_seated-tests";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import { createReplayBackend } from "#adapters/replay-backend/replay-backend.adapter.ts";
import { parseCast } from "#adapters/replay-backend/replay-backend.policy.ts";
import type { BootedDaemon, BootOptions, DaemonHome } from "./_harness.ts";
import { bootDaemon, drive, makeHome, makeRealHome, scriptOf, unwrap } from "./_harness.ts";

const FRAME_POLLS = 300;
const ALIVE_POLLS = 200;
const POLL_INTERVAL_MS = 5;
const SEAT_READY_LIMIT_MS = 10_000;
const CONVERSATION_TIMEOUT_MS = 30_000;
/** Where the cast puts each chunk of the recording, in seconds from its start. */
const FIRST_CHUNK_AT_S = 0.1;
const SECOND_CHUNK_AT_S = 0.2;
const LATER_CHUNK_AT_S = 0.3;

async function pollForFrame(
  booted: BootedDaemon,
  seatName: string,
  snippet: string,
  startHash?: string,
): Promise<{ frame: string; hash: string }> {
  let observedHash: string | undefined = startHash;
  for (let attempt = 0; attempt < FRAME_POLLS; attempt += 1) {
    const reply = unwrap(await booted.host.readScreen(seatName, observedHash));
    if ("frame" in reply) {
      if (reply.frame.includes(snippet)) {
        return reply;
      }
      observedHash = reply.hash;
    } else {
      observedHash = reply.hash;
    }
    await Bun.sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`screen never showed "${snippet}"`);
}

async function waitForAlive(
  booted: BootedDaemon,
  seatName: string,
  shouldBeAlive: boolean,
): Promise<{ isAlive: boolean }> {
  for (let attempt = 0; attempt < ALIVE_POLLS; attempt += 1) {
    const reply = unwrap(await booted.host.alive(seatName));
    if (reply.isAlive === shouldBeAlive) {
      return reply;
    }
    await Bun.sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`seat ${seatName} never reached alive=${shouldBeAlive}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A row of the list reply, cut down to the fields that do not vary from run to run. */
function maskedRow(row: unknown): { readonly seat: unknown; readonly hasExited: unknown } {
  if (!isRecord(row)) {
    throw new Error("a seat row of the list reply is not an object");
  }
  return { seat: row.seat, hasExited: row.hasExited };
}

/** Replaces what differs between runs, a pid or a token, with whether it is there. */
function maskedEntry(entry: unknown): unknown {
  if (!isRecord(entry)) {
    return entry;
  }
  if ("seat" in entry && "pid" in entry && "token" in entry) {
    return {
      seat: entry.seat,
      pid: entry.pid !== undefined,
      token: typeof entry.token === "string" && entry.token.length > 0,
      extensionFields: entry.extensionFields,
    };
  }
  if ("seats" in entry && Array.isArray(entry.seats)) {
    return { seats: entry.seats.map(maskedRow) };
  }
  return entry;
}

function maskStream(raw: readonly unknown[]): readonly unknown[] {
  return raw.map((entry) => maskedEntry(entry));
}

interface Conversation {
  readonly boot: BootOptions;
  /** Holds once the seat can take keys. A scripted seat can from its start. */
  isSeatReady?(): Promise<boolean>;
}

/** Polls `isReady` until it holds, or throws once the time runs out. */
async function waitForSeatReady(isReady: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + SEAT_READY_LIMIT_MS;
  while (!(await isReady())) {
    if (Date.now() > deadline) {
      throw new Error("the seat never became ready for keys");
    }
    await Bun.sleep(POLL_INTERVAL_MS);
  }
}

async function teardownConversation(booted: BootedDaemon | undefined, home: DaemonHome): Promise<unknown[]> {
  const errors: unknown[] = [];
  if (booted !== undefined) {
    try {
      await booted.stop();
    } catch (stopError: unknown) {
      errors.push(stopError);
    }
  }
  try {
    await home.remove();
  } catch (removeError: unknown) {
    errors.push(removeError);
  }
  return errors;
}

function throwTeardownErrors(errors: readonly unknown[]): void {
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "no-tells teardown failed");
  }
}

async function runConversation(home: DaemonHome, conversation: Conversation): Promise<readonly unknown[]> {
  let booted: BootedDaemon | undefined;
  let primaryError: unknown;
  let teardownErrors: unknown[] = [];
  const collected: unknown[] = [];
  try {
    booted = await bootDaemon(home, conversation.boot);
    const spawnReply = unwrap(await booted.host.spawn({ seat: "probe", provider: "claude" }));
    collected.push(spawnReply);
    if (conversation.isSeatReady !== undefined) {
      await waitForSeatReady(conversation.isSeatReady);
    }
    const firstWriteReply = unwrap(await booted.host.write({ seat: "probe", bytes: "go\n" }));
    collected.push(firstWriteReply);
    const firstScreen = await pollForFrame(booted, "probe", "first chunk");
    collected.push(firstScreen);
    const secondWriteReply = unwrap(await booted.host.write({ seat: "probe", bytes: "again\n" }));
    collected.push(secondWriteReply);
    const secondScreen = await pollForFrame(booted, "probe", "second chunk", firstScreen.hash);
    collected.push(secondScreen);
    const seatList = unwrap(await booted.host.list());
    collected.push(seatList);
    const firstAlive = unwrap(await booted.host.alive("probe"));
    collected.push(firstAlive);
    const killOutcome = unwrap(await drive(booted.root, booted.host.kill("probe")));
    collected.push(killOutcome);
    const secondAlive = await waitForAlive(booted, "probe", false);
    collected.push(secondAlive);
  } catch (error: unknown) {
    primaryError = error;
    throw error;
  } finally {
    teardownErrors = await teardownConversation(booted, home);
    if (primaryError !== undefined) {
      for (const teardownError of teardownErrors) {
        process.stderr.write(`no-tells teardown failed after error: ${String(teardownError)}\n`);
      }
    }
  }
  throwTeardownErrors(teardownErrors);
  return collected;
}

test(
  "sim, replay and real produce the same masked stream",
  async () => {
    const simHome = await makeHome();
    const simStream = await runConversation(simHome, {
      boot: { scriptFor: scriptOf(["first chunk\r\n", "second chunk\r\n"]) },
    });

    const castText = [
      '{"version":2,"width":80,"height":24}',
      JSON.stringify([FIRST_CHUNK_AT_S, "o", "first chunk\r\n"]),
      JSON.stringify([SECOND_CHUNK_AT_S, "o", "second chunk\r\n"]),
      JSON.stringify([LATER_CHUNK_AT_S, "o", "later chunk\r\n"]),
    ].join("\n");
    const parsedCast = parseCast(castText);
    if (!parsedCast.ok) {
      throw new Error(`cast parse failed: ${parsedCast.error}`);
    }
    const replayHome = await makeHome();
    const replayStream = await runConversation(replayHome, {
      boot: {
        launcher: () =>
          createReplayBackend({
            castFor: () => ({ cast: parsedCast.value, markers: [] }),
            firstPid: 900_000_000,
          }),
      },
    });

    const realHome = await makeRealHome();
    // The real seat's script turns echo off before it reads, and says so with a file.
    const realStream = await runConversation(realHome, {
      boot: { launcher: () => createBunTerminalAdapter() },
      isSeatReady: () => Bun.file(realHome.seatReadyPath).exists(),
    });

    const maskedSim = maskStream(simStream);
    const maskedReplay = maskStream(replayStream);
    const maskedReal = maskStream(realStream);

    expect(maskedSim).toEqual(maskedReplay);
    expect(maskedSim).toEqual(maskedReal);
  },
  CONVERSATION_TIMEOUT_MS,
);
