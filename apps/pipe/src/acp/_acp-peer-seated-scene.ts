import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine } from "./_acp-fake.ts";
import { ownChild } from "./_acp-owned-processes.ts";
import { agentOf } from "./_acp-peer-crash-agent.ts";
import { peerFolder } from "./_acp-peer-scene.ts";
import { type Ending, endingOf, waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, numberField, parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

/*
 * A real `seatd-pipe --acp` on a scripted `agy`, with whatever its environment says of a seat, and what a peer can
 * learn of it from the session record it wrote and nothing else.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
/** The runtime this scene spawns the bridge on, as `_acp-peer-crash-scene.ts` reaches it. */
const RUNTIME: string = Bun.argv[0] ?? "bun";
const TOKEN_DIGITS = 64;
/** What the daemon's plan sets over a pipe seat's program (32-pipe-seats.md section 2, step 4). */
const SEAT_IDENTITY: readonly (readonly [string, string])[] = [
  ["SEATD_SEAT", "seatd-dev-desktop"],
  ["SEATD_SEAT_TOKEN", "a".repeat(TOKEN_DIGITS)],
  ["TORAD_SEAT", "seatd-dev-desktop"],
  ["TORAD_SEAT_TOKEN", "a".repeat(TOKEN_DIGITS)],
];
const SESSION = "seated-1";
const AGY_SESSION = "agy-1";
/** The tool the open-turn agent yields on, so the turn can be steered while it runs. */
const OPEN_TOOL = "foreground-build";

/**
 * An `agy` whose first turn stays open on a foreground tool, so both doors' messages arrive while one turn runs. It
 * writes every `session/prompt` it is given to `prompts` and answers each steer.
 */
const OPEN_TURN_AGENT: string = [
  "#!/bin/sh",
  "prompts=0",
  "while IFS= read -r line; do",
  `  id=$(printf '%s' "$line" | sed -n 's/^{"jsonrpc":"2.0","id":\\([0-9]*\\),.*/\\1/p')`,
  '  [ -n "$id" ] || continue',
  '  case "$line" in',
  "    *'\"session/prompt\"'*)",
  "      prompts=$((prompts + 1))",
  `      printf '%s\\n' "$line" >> '{{ROOT}}/prompts'`,
  `      if [ "$prompts" = 1 ]; then printf '%s\\n' '{{UPDATE}}'; continue; fi ;;`,
  "  esac",
  `  printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"sessionId":"${AGY_SESSION}","stopReason":"end_turn"}}\\n' "$id"`,
  "done",
  "",
].join("\n");

/** `OPEN_TURN_AGENT` for one scene's folder: it writes there, and yields the tool card that opens the turn. */
function openTurnAgent(root: string): string {
  const update = JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: AGY_SESSION,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: OPEN_TOOL,
        title: "build",
        kind: "execute",
        status: "in_progress",
      },
    },
  });
  return OPEN_TURN_AGENT.replaceAll("{{ROOT}}", root).replaceAll("{{UPDATE}}", update);
}

/** An `agy` that is signed out: it answers `initialize`, and refuses to open or resume any conversation. */
const SIGNED_OUT_AGENT: string = [
  "#!/bin/sh",
  "while IFS= read -r line; do",
  `  id=$(printf '%s' "$line" | sed -n 's/^{"jsonrpc":"2.0","id":\\([0-9]*\\),.*/\\1/p')`,
  '  [ -n "$id" ] || continue',
  '  case "$line" in',
  `    *'"initialize"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1}}\\n' "$id" ;;`,
  `    *) printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Authentication required"}}\\n' "$id" ;;`,
  "  esac",
  "done",
  "",
].join("\n");

interface Bridge {
  readonly root: string;
  readonly child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly recordPath: string;
  /** The bridge having exited, which ends any wait on what it would have done. */
  readonly ending: Ending;
  /** Everything the bridge wrote to Desktop so far. */
  said(): string;
  /** Every `session/prompt` the scripted agent was given so far. */
  prompts(): Promise<string>;
}

/** What a peer learns from the record alone: where the socket is, and the auth line its key file gives. */
interface PeerView {
  readonly record: JsonRecord;
  readonly socketPath: string;
  readonly keyPath: string;
  readonly auth: string;
}

/** The scripted agent reads no MCP folder, so its servers stay on ACP and no notice is sent to connect them. */
const BRIDGE_COMMAND: readonly string[] = [
  RUNTIME,
  PIPE,
  "--acp",
  "--acp-mcp-folder=off",
  `--session-id=${SESSION}`,
  "--agy-reads=off",
];

/**
 * Starts the bridge on a scripted `agy`, the only one its PATH can reach, and waits for its session record. With
 * `agent` left out, the agent opens a conversation, writes every prompt it is given to `prompts` and answers it.
 */
async function startBridge(options: {
  readonly identity: readonly (readonly [string, string])[];
  /** The agent body, or `"open-turn"` for the one whose first turn stays open (`openTurnAgent`). */
  readonly agent?: string;
  /** What a launcher says of the daemon holding the seat, left out when no launcher says anything. */
  readonly peerSocket?: "on" | "off" | undefined;
  trackRoot(root: string): void;
}): Promise<Bridge> {
  const root = await peerFolder();
  options.trackRoot(root);
  await Bun.write(`${root}/bin/agy`, agentBody(root, options.agent));
  // `agentOf` answers every prompt once this file is there.
  if (options.agent !== "open-turn") {
    await Bun.write(`${root}/resumed`, "");
  }
  await Bun.$`mkdir -p ${root}/project && chmod 700 ${root}/bin/agy`.quiet();
  const launcherFlags: string[] = [];
  if (options.peerSocket !== undefined) {
    launcherFlags.push(`--peer-socket=${options.peerSocket}`);
  }
  const child = Bun.spawn({
    cmd: [...BRIDGE_COMMAND, ...launcherFlags],
    cwd: `${root}/project`,
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", root],
      ["PATH", `${root}/bin:/usr/bin:/bin`],
      ...options.identity,
    ]),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  // Owned in the statement that starts it: a test the runner gives up on still has its bridge ended.
  ownChild(child);
  const chunks: string[] = [];
  const reading = (async (): Promise<void> => {
    for await (const chunk of child.stdout) {
      chunks.push(new TextDecoder().decode(chunk));
    }
  })().catch((error: unknown) => {
    reportError(error);
  });
  const recordPath = `${root}/.claude/sessions/${child.pid}.json`;
  const bridge: Bridge = {
    root,
    child,
    recordPath,
    ending: endingOf(child, { readers: [reading] }),
    said: (): string => chunks.join(""),
    prompts: async (): Promise<string> => {
      const file = Bun.file(`${root}/prompts`);
      if (await file.exists()) {
        return await file.text();
      }
      return "";
    },
  };
  try {
    await waitUntil(() => peerPathExists(recordPath), "the bridge's session record", {
      ending: bridge.ending,
    });
    child.stdin.write(`${JSON.stringify(controlLine("init-1", { subtype: "initialize" }))}\n`);
    return bridge;
  } catch (error) {
    await ended(bridge);
    throw error;
  }
}

/** The scripted agent to run: the one a case named, the open-turn one, or the answering default. */
function agentBody(root: string, agent: string | undefined): string {
  if (agent === "open-turn") {
    return openTurnAgent(root);
  }
  return agent ?? agentOf(root, { agy: AGY_SESSION, toolId: "unused" });
}

async function ended(bridge: Bridge): Promise<void> {
  if (bridge.child.exitCode === null && bridge.child.signalCode === null) {
    bridge.child.kill("SIGKILL");
    await bridge.child.exited;
  }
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
  const hash = new Bun.CryptoHasher("sha256").update(socketPath).digest("hex");
  const keyPath = `${bridge.root}/.claude/sessions/${pid}.${hash}.key`;
  const key: unknown = await Bun.file(keyPath).json();
  if (!isJsonRecord(key) || typeof key.peerToken !== "string") {
    throw new Error("the key beside the record holds no token");
  }
  return { record, socketPath, keyPath, auth: JSON.stringify({ type: "auth", token: key.peerToken }) };
}

function occurrences(text: string, word: string): number {
  return text.split(word).length - 1;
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
  ended,
  OPEN_TOOL,
  occurrences,
  openTurnAgent,
  peerViewOf,
  recordOf,
  replayedTo,
  SEAT_IDENTITY,
  SESSION,
  SIGNED_OUT_AGENT,
  startBridge,
  TOKEN_DIGITS,
  transcriptRecords,
};
