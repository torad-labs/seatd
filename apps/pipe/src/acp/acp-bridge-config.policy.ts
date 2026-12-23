import type { AgyReadMode } from "../adapters/agy-state/agy-paths.policy.ts";
import { MODEL_PREFIX } from "./acp-args.policy.ts";
import { LAUNCHER_FLAGS, type LauncherSaid, launcherSaidOf } from "./acp-launcher-identity.policy.ts";
import type { PeerSocketMode } from "./acp-peer-record.policy.ts";

/*
 * Declarative bridge flags for `seatd-pipe --acp` and `seatd-pipe --codex`, passed via `pipeModelSwitches[].translatorArgs`
 * in `harness-profiles.json` so any ACP or Codex-compatible harness can be wired into Desktop without editing code.
 */

const DEFAULT_ACP_BINARY = "agy";
const DEFAULT_ACP_ARGS = ["acp"] as const;
const DEFAULT_ACP_ADD_DIR_FLAG = "--add-dir";
const DEFAULT_CODEX_BINARY = "codex";
const DEFAULT_CODEX_PREFIX = "claude-oai--";
const HOME_PREFIX = "~/";
const TRAILING_SLASHES = /\/+$/u;
const STANDS_IN_FOR = "--stands-in-for";
/**
 * Where agy compacts on its own: in 15 compactions across 8 real transcripts the last call before agy's `CHECKPOINT`
 * held 488,933 to 511,468 tokens, and agy 1.5.15's checkpointer defaults to `max_token_limit: "512000"`.
 */
const DEFAULT_AGY_COMPACT_AT = 512_000;
const WHOLE_TOKENS = /^\d+$/u;
const AGY_READS = "--agy-reads";
const EXTRA_SETTINGS = "--extra-settings";
/** Where the default `agy` is, for a launcher that found it itself. Another agent is `--acp-bin`. */
const AGY_BIN = "--agy-bin";
const PEER_SOCKET = "--peer-socket";
/** Who the session speaks to: Desktop, unless an adapter runs it (`acp-record-wire.service.ts`). */
const WIRE = "--acp-wire";
/**
 * Flags whose value is a word: written bare they take none, so the value reader refuses them by name. A launcher's
 * flags are among them: one written bare was still given, and is read as said in no usable way, never as not said.
 */
const WORD_FLAGS = new Set([AGY_READS, PEER_SOCKET, WIRE, ...LAUNCHER_FLAGS]);

const ACP_FLAGS = new Set([
  AGY_READS,
  PEER_SOCKET,
  WIRE,
  "--acp-bin",
  AGY_BIN,
  "--acp-arg",
  "--acp-prefix",
  "--acp-add-dir-flag",
  "--acp-bypass-flag",
  "--acp-mcp-share",
  "--acp-compact-at",
  "--acp-own-mcp-config",
  "--acp-schedule-owner",
  "--acp-launch-witness",
  "--acp-mcp-folder",
  ...LAUNCHER_FLAGS,
  EXTRA_SETTINGS,
]);
const CODEX_FLAGS = new Set([AGY_READS, "--codex-bin", "--codex-prefix"]);

/** What the launcher that started the translator said of itself (`acp-launcher-identity.policy.ts`) is part of it. */
interface AcpBridgeConfig extends Partial<LauncherSaid> {
  readonly prefix: string;
  readonly binary: string;
  readonly binaryArgs: readonly string[];
  readonly addDirFlag: string | undefined;
  /**
   * A flag the agent is started with in bypass mode (`--acp-bypass-flag`), for an agent that needs one. `agy` gets
   * none: the bridge allows each request itself while the mode is bypass, so a mode set later still takes hold. An
   * agent started with such a flag approves on its own for as long as it runs, whatever mode Desktop sets after.
   */
  readonly bypassFlag: string | undefined;
  readonly isDefaultAgy: boolean;
  /** The session arms schedules itself and refuses the agent's own (`acp-owned-schedule-mcp.service.ts`). */
  readonly isScheduleOwner?: boolean | undefined;
  /**
   * Each command the default `agy` launches is tied to its call (`acp-launch-witness.policy.ts`);
   * `--acp-launch-witness=off` leaves it out.
   */
  readonly hasLaunchWitness?: boolean | undefined;
  /**
   * The default `agy` reads the session's MCP servers from a folder of the translator's, where every tool stays
   * callable (`acp-agy-registration.policy.ts`); `--acp-mcp-folder=off` sends them over ACP as any other agent gets
   * them, which holds them to `agy`'s tool budget.
   */
  readonly hasMcpFolder?: boolean | undefined;
  /** The person's MCP share file: servers kept from the agent or routed through the bridge. */
  readonly mcpSharePath?: string | undefined;
  /** The context size at which the agent compacts on its own (`--acp-compact-at`); `0` says it never does. */
  readonly compactAt: number | undefined;
  /** The agent's own MCP config, which it loads itself (`--acp-own-mcp-config`); its servers are listed too. */
  readonly ownMcpConfigPath: string | undefined;
  readonly agyReads: AgyReadMode;
  /**
   * What a launcher said of the daemon holding this seat (`--peer-socket`), and `undefined` when none said anything.
   * `acp-peer-record.policy.ts` turns it into what the session record says of the socket this bridge serves.
   */
  readonly peerSocket: PeerSocketMode | undefined;
  /** An adapter runs the session and reads the record it keeps, in place of Desktop and its frames. */
  readonly isRecorded?: boolean | undefined;
  /** Claude Code settings files whose hooks run beside the standard sources' (`--extra-settings`, repeatable). */
  readonly extraSettingsPaths: readonly string[];
  /**
   * A launcher started this translator in place of a program (`--stands-in-for`, which only a launcher passes), and
   * kills it a few seconds after SIGTERM at a model swap (`pipe-child-stop.service.ts`).
   */
  readonly isLaunched: boolean;
  readonly restArgv: readonly string[];
}

interface CodexBridgeConfig {
  readonly prefix: string;
  readonly binary: string;
  readonly agyReads: AgyReadMode;
  readonly restArgv: readonly string[];
}

function expandHomePath(raw: string, homeDir: string | undefined): string {
  if (!raw.startsWith(HOME_PREFIX) || homeDir === undefined || homeDir.length === 0) {
    return raw;
  }
  return `${homeDir.replace(TRAILING_SLASHES, "")}/${raw.slice(HOME_PREFIX.length)}`;
}

function isStandInFlag(arg: string | undefined): boolean {
  return arg === STANDS_IN_FOR || arg?.startsWith(`${STANDS_IN_FOR}=`) === true;
}

/** True for the argv token from which the original program's arguments begin and bridge flags stop. */
function isOperandBoundary(arg: string | undefined): boolean {
  return arg === "--" || isStandInFlag(arg);
}

function pushFlagValue(values: Map<string, string[]>, flag: string, value: string): void {
  const list = values.get(flag) ?? [];
  list.push(value);
  values.set(flag, list);
}

/*
 * Reads bridge flags only from the translator's own arguments: scanning stops at `--` or `--stands-in-for`, after
 * which every token belongs to the stood-in program and is passed on verbatim, so an operand or prompt there can
 * never choose the bridge's binary. A bare flag never takes a boundary token as its value.
 */
function extractBridgeFlags(
  argv: readonly string[],
  known: ReadonlySet<string>,
): {
  readonly values: Map<string, string[]>;
  readonly restArgv: string[];
  readonly boundary: string | undefined;
} {
  const values = new Map<string, string[]>();
  const restArgv: string[] = [];
  let index = 0;
  while (index < argv.length && !isOperandBoundary(argv[index])) {
    const arg = argv[index] ?? "";
    const eq = arg.indexOf("=");
    let flag = arg;
    if (eq !== -1) {
      flag = arg.slice(0, eq);
    }
    const next = argv[index + 1];
    index += 1;
    if (!known.has(flag)) {
      restArgv.push(arg);
    } else if (eq !== -1) {
      pushFlagValue(values, flag, arg.slice(eq + 1));
    } else if (next !== undefined && !isOperandBoundary(next)) {
      pushFlagValue(values, flag, next);
      index += 1;
    } else if (WORD_FLAGS.has(flag)) {
      pushFlagValue(values, flag, "");
    }
  }
  restArgv.push(...argv.slice(index));
  return { values, restArgv, boundary: argv[index] };
}

function lastNonEmpty(list: readonly string[] | undefined): string | undefined {
  const last = list?.at(-1);
  if (last === undefined || last.trim().length === 0) {
    return undefined;
  }
  return last;
}

function mcpSharePathOf(
  values: ReadonlyMap<string, string[]>,
  homeDir: string | undefined,
): string | undefined {
  const raw = lastNonEmpty(values.get("--acp-mcp-share"));
  if (raw === undefined) {
    return undefined;
  }
  return expandHomePath(raw, homeDir);
}

function peerSocketModeOf(values: ReadonlyMap<string, string[]>): PeerSocketMode | undefined {
  let mode: PeerSocketMode | undefined;
  for (const value of values.get(PEER_SOCKET) ?? []) {
    if (value !== "on" && value !== "off") {
      throw new Error("--peer-socket must be on or off");
    }
    mode = value;
  }
  return mode;
}

function isRecordedBy(values: ReadonlyMap<string, readonly string[]>): boolean {
  const wires = values.get(WIRE) ?? [];
  if (wires.some((wire) => wire !== "record" && wire !== "desktop")) {
    throw new Error("--acp-wire must be desktop or record");
  }
  return wires.at(-1) === "record";
}

function agyReadModeOf(values: ReadonlyMap<string, string[]>): AgyReadMode {
  let mode: AgyReadMode = "session";
  for (const value of values.get(AGY_READS) ?? []) {
    if (value !== "session" && value !== "off") {
      throw new Error("--agy-reads must be session or off");
    }
    mode = value;
  }
  return mode;
}

function compactAtOf(values: ReadonlyMap<string, string[]>, isDefaultAgy: boolean): number | undefined {
  const raw = lastNonEmpty(values.get("--acp-compact-at"))?.trim();
  let tokens: number | undefined;
  if (raw !== undefined && WHOLE_TOKENS.test(raw)) {
    tokens = Number(raw);
  } else if (isDefaultAgy) {
    tokens = DEFAULT_AGY_COMPACT_AT;
  }
  if (tokens === 0) {
    return undefined;
  }
  return tokens;
}

/**
 * Whether the session runs schedules itself (`--acp-schedule-owner=seatd`), as it does for the default `agy`, whose
 * own schedules nothing outside it can cancel, unless `--acp-schedule-owner=agy` leaves them to it.
 */
function scheduleOwnerOf(values: ReadonlyMap<string, readonly string[]>, isDefaultAgy: boolean): boolean {
  const owner = lastNonEmpty(values.get("--acp-schedule-owner"));
  if (owner === undefined) {
    return isDefaultAgy;
  }
  return owner === "seatd";
}

function parseAcpBridgeConfig(argv: readonly string[], homeDir?: string | undefined): AcpBridgeConfig {
  const { values, restArgv, boundary } = extractBridgeFlags(argv, ACP_FLAGS);
  const rawBin = lastNonEmpty(values.get("--acp-bin"));
  const isDefaultAgy = rawBin === undefined;
  const binary = expandHomePath(rawBin ?? lastNonEmpty(values.get(AGY_BIN)) ?? DEFAULT_ACP_BINARY, homeDir);
  let binaryArgs: readonly string[] = values.get("--acp-arg") ?? [];
  if (binaryArgs.length === 0 && isDefaultAgy) {
    binaryArgs = DEFAULT_ACP_ARGS;
  }
  let addDirFlag = lastNonEmpty(values.get("--acp-add-dir-flag"));
  if (addDirFlag === undefined && isDefaultAgy) {
    addDirFlag = DEFAULT_ACP_ADD_DIR_FLAG;
  }
  const bypassFlag = lastNonEmpty(values.get("--acp-bypass-flag"));
  const configPath = lastNonEmpty(values.get("--acp-own-mcp-config"));
  let ownMcpConfigPath: string | undefined;
  if (configPath !== undefined) {
    ownMcpConfigPath = expandHomePath(configPath, homeDir);
  }
  return {
    prefix: lastNonEmpty(values.get("--acp-prefix")) ?? MODEL_PREFIX,
    binary,
    binaryArgs,
    addDirFlag,
    bypassFlag,
    isDefaultAgy,
    ...(scheduleOwnerOf(values, isDefaultAgy) && { isScheduleOwner: true }),
    ...(isDefaultAgy &&
      lastNonEmpty(values.get("--acp-launch-witness")) !== "off" && { hasLaunchWitness: true }),
    ...(isDefaultAgy &&
      addDirFlag !== undefined &&
      lastNonEmpty(values.get("--acp-mcp-folder")) !== "off" && { hasMcpFolder: true }),
    mcpSharePath: mcpSharePathOf(values, homeDir),
    compactAt: compactAtOf(values, isDefaultAgy),
    ownMcpConfigPath,
    agyReads: agyReadModeOf(values),
    peerSocket: peerSocketModeOf(values),
    ...(isRecordedBy(values) && { isRecorded: true }),
    extraSettingsPaths: (values.get(EXTRA_SETTINGS) ?? [])
      .filter((path) => path.trim().length > 0)
      .map((path) => expandHomePath(path, homeDir)),
    // Only the boundary the translator's own flags end at: past `--`, a `--stands-in-for` is an operand's text.
    isLaunched: isStandInFlag(boundary),
    ...launcherSaidOf(values),
    restArgv,
  };
}

function parseCodexBridgeConfig(argv: readonly string[], homeDir?: string | undefined): CodexBridgeConfig {
  const { values, restArgv } = extractBridgeFlags(argv, CODEX_FLAGS);
  const rawBin = lastNonEmpty(values.get("--codex-bin")) ?? DEFAULT_CODEX_BINARY;
  return {
    prefix: lastNonEmpty(values.get("--codex-prefix")) ?? DEFAULT_CODEX_PREFIX,
    binary: expandHomePath(rawBin, homeDir),
    agyReads: agyReadModeOf(values),
    restArgv,
  };
}

export type { AcpBridgeConfig, CodexBridgeConfig };
export { parseAcpBridgeConfig, parseCodexBridgeConfig };
