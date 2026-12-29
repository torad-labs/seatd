import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import { awaitAlive, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  type BootOptions,
  bootDaemon,
  type DaemonHome,
  drive,
  makeHome,
  makeRealHome,
  scriptOf,
  unwrap,
} from "./_harness.ts";

const CONVERSATION_TIMEOUT_MS = 30_000;

const cleanups = createCleanups();
afterEach(cleanups.runAll);

/** The seat's screen once it shows `text`, each read asking only for what changed since the last one's hash. */
function frameShowing(
  booted: BootedDaemon,
  text: string,
  startHash?: string,
): Promise<{ frame: string; hash: string }> {
  let seenHash = startHash;
  return awaitValue(
    booted,
    async () => {
      const reply = unwrap(await booted.host.readScreen("probe", seenHash));
      seenHash = reply.hash;
      if ("frame" in reply && reply.frame.includes(text)) {
        return reply;
      }
    },
    { what: `"${text}" on the screen`, clockSliceMs: 1 },
  );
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

/** Every reply of one spawn, write, read, list and kill of a seat, in order. */
async function runConversation(home: DaemonHome, conversation: Conversation): Promise<readonly unknown[]> {
  cleanups.add(() => home.remove());
  const booted = await bootDaemon(home, conversation.boot);
  cleanups.add(async () => {
    await booted.stop();
  });
  const { host } = booted;
  const collected: unknown[] = [];
  collected.push(unwrap(await host.spawn({ seat: "probe", provider: "claude" })));
  await awaitValue(booted, async () => (await conversation.isSeatReady?.()) !== false || undefined, {
    what: "the seat ready for keys",
    clockSliceMs: 1,
  });
  collected.push(unwrap(await host.write({ seat: "probe", bytes: "go\n" })));
  const firstScreen = await frameShowing(booted, "first chunk");
  collected.push(firstScreen);
  collected.push(unwrap(await host.write({ seat: "probe", bytes: "again\n" })));
  collected.push(await frameShowing(booted, "second chunk", firstScreen.hash));
  collected.push(unwrap(await host.list()));
  collected.push(unwrap(await host.alive("probe")));
  collected.push(unwrap(await drive(booted.root, host.kill("probe"))));
  await awaitAlive(booted, "probe", { isAlive: false });
  collected.push(unwrap(await host.alive("probe")));
  return collected;
}

test(
  "sim and real produce the same masked stream",
  async () => {
    const simStream = await runConversation(await makeHome(), {
      boot: { scriptFor: scriptOf(["first chunk\r\n", "second chunk\r\n"]) },
    });

    const realHome = await makeRealHome();
    // The real seat's script turns echo off before it reads, and says so with a file.
    const realStream = await runConversation(realHome, {
      boot: { launcher: () => createBunTerminalAdapter() },
      isSeatReady: () => Bun.file(realHome.seatReadyPath).exists(),
    });

    expect(maskStream(simStream)).toEqual(maskStream(realStream));
  },
  CONVERSATION_TIMEOUT_MS,
);
