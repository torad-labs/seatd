import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine } from "./_acp-fake.ts";
import { layFakeAgy, messagesGivenIn, removeAgyFolder } from "./_acp-fake-agy-control.adapter.ts";
import type { FakeAgyPlan } from "./_acp-fake-agy-wire.adapter.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { ended, said, translator } from "./_acp-peer-crash-bridge.ts";
import { inboxKeyPath, peerFolder, validPeerAuth } from "./_acp-peer-scene.ts";
import { type Ending, waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, numberField, parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

/*
 * A real `seatd-pipe --agy` on a stand-in `agy`, with whatever its environment says of a seat, and what a peer can
 * learn of it from the session record it wrote and nothing else.
 */

const TOKEN_DIGITS = 64;
/** What the daemon's plan sets over a pipe seat's program. */
const SEAT_IDENTITY: readonly (readonly [string, string])[] = [
  ["SEATD_SEAT", "seatd-dev-desktop"],
  ["SEATD_SEAT_TOKEN", "a".repeat(TOKEN_DIGITS)],
  ["TORAD_SEAT", "seatd-dev-desktop"],
  ["TORAD_SEAT_TOKEN", "a".repeat(TOKEN_DIGITS)],
];
const SESSION = "seated-1";
/** An `agy` that answers whatever it is given. */
const ANSWERS: FakeAgyPlan = { reply: "Understood." };
/** An `agy` that is signed out: it opens no conversation. */
const SIGNED_OUT: FakeAgyPlan = { isSignedOut: true };

interface Bridge {
  readonly root: string;
  readonly child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly recordPath: string;
  /** The bridge having exited, which ends any wait on what it would have done. */
  readonly ending: Ending;
  /** Everything the bridge wrote to Desktop so far. */
  said(): string;
  /** Every message `agy` was given so far, with what it was told beside each. */
  prompts(): Promise<string>;
}

/** What a peer learns from the record alone: where the socket is, and the auth line its key file gives. */
interface PeerView {
  readonly record: JsonRecord;
  readonly socketPath: string;
  readonly keyPath: string;
  readonly auth: string;
}

/** The folders of the bridges started, which `endBridges` removes. */
const roots: string[] = [];

/** Starts the bridge on a stand-in `agy`, the only one its PATH can reach, and waits for its session record. */
async function startBridge(options: {
  readonly identity: readonly (readonly [string, string])[];
  /** What `agy` does by itself; it answers whatever it is given when left out. */
  readonly plan?: FakeAgyPlan;
  /** What a launcher says of the daemon holding the seat, left out when no launcher says anything. */
  readonly peerSocket?: "on" | "off" | undefined;
}): Promise<Bridge> {
  const root = await peerFolder();
  roots.push(root);
  await layFakeAgy(root, options.plan ?? ANSWERS);
  await Bun.$`mkdir -p ${root}/project`.quiet();
  const launcherFlags: string[] = [];
  if (options.peerSocket !== undefined) {
    launcherFlags.push(`--peer-socket=${options.peerSocket}`);
  }
  const child = translator(
    root,
    [`--session-id=${SESSION}`, ...launcherFlags],
    [["PATH", `${root}/bin:/usr/bin:/bin`], ...options.identity],
  );
  const out = said(child);
  const recordPath = `${root}/.claude/sessions/${child.pid}.json`;
  const bridge: Bridge = {
    root,
    child,
    recordPath,
    ending: out.ending,
    said: out.text,
    prompts: async (): Promise<string> => {
      const given = await messagesGivenIn(root);
      return given.flatMap((message) => [...message.told, message.text]).join("\n");
    },
  };
  try {
    await waitUntil(() => peerPathExists(recordPath), "the bridge's session record", {
      ending: bridge.ending,
    });
    child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
    return bridge;
  } catch (error) {
    await ended(child);
    throw error;
  }
}

/** Ends every bridge, then removes each folder once the stand-in `agy`s in it have ended. */
async function endBridges(): Promise<void> {
  endOwned();
  await Promise.all(roots.splice(0).map(removeAgyFolder));
}

/** The session record as it stands: everything a peer, or seatd's own daemon, can learn about this session. */
async function recordOf(bridge: Bridge): Promise<JsonRecord> {
  const record: unknown = await Bun.file(bridge.recordPath).json();
  if (!isJsonRecord(record)) {
    throw new Error("the session record is not an object");
  }
  return record;
}

async function peerViewOf(bridge: Bridge): Promise<PeerView> {
  const record = await recordOf(bridge);
  const socketPath = stringField(record, "messagingSocketPath");
  const pid = numberField(record, "pid");
  if (socketPath === undefined || record.peerProtocol !== 1 || pid === undefined) {
    throw new Error(`the session record names no peer socket: ${JSON.stringify(record)}`);
  }
  const keyPath = inboxKeyPath(`${bridge.root}/.claude`, pid, socketPath);
  return { record, socketPath, keyPath, auth: await validPeerAuth(keyPath) };
}

/** The user lines the bridge replayed to Desktop. */
function replayedTo(desktop: string): JsonRecord[] {
  return desktop
    .split("\n")
    .map((line) => parseJsonRecordLine(line))
    .filter((line): line is JsonRecord => line?.type === "user");
}

/** The Claude transcript the bridge keeps for this session, which both doors' records go into. */
async function transcriptOf(bridge: Bridge): Promise<string> {
  const found = await Bun.$`ls ${bridge.root}/.claude/projects/*/${SESSION}.jsonl`.quiet().text();
  return found.trim();
}

/** Every record of the session's transcript. */
async function transcriptRecords(bridge: Bridge): Promise<JsonRecord[]> {
  const jsonl = await Bun.file(await transcriptOf(bridge)).text();
  return jsonl
    .split("\n")
    .map((line) => parseJsonRecordLine(line))
    .filter((record): record is JsonRecord => record !== undefined);
}

export type { Bridge };
export {
  endBridges,
  peerViewOf,
  recordOf,
  replayedTo,
  SEAT_IDENTITY,
  SESSION,
  SIGNED_OUT,
  startBridge,
  TOKEN_DIGITS,
  transcriptRecords,
};
