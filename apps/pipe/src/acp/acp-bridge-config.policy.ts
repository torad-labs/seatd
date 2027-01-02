import { expandHomePath } from "@seatd/pipe-plan/model-switch";
import { MODEL_PREFIX } from "./acp-args.policy.ts";
import { lastNonBlank, STAND_IN_FLAG } from "./acp-claude-flags.policy.ts";
import { LAUNCHER_FLAGS, type LauncherSaid, launcherSaidOf } from "./acp-launcher-identity.policy.ts";
import type { PeerSocketMode } from "./acp-peer-record.policy.ts";

/*
 * Declarative bridge flags for `seatd-pipe --agy` and `seatd-pipe --codex`, passed via
 * `pipeModelSwitches[].translatorArgs` in `harness-profiles.json`, so how each harness is wired into Desktop changes
 * without editing code.
 */

const DEFAULT_AGY_BINARY = "agy";
const DEFAULT_CODEX_BINARY = "codex";
const DEFAULT_CODEX_PREFIX = "claude-oai--";
/** Where `agy` is, for a launcher that found it itself. */
const AGY_BIN = "--agy-bin";
/** Whether the session record names the socket the bridge serves (`acp-peer-record.policy.ts`). */
const PEER_SOCKET = "--peer-socket";
/** How the bridge speaks to AGY. There is one way, on AGY's own terminal, which a launcher may still name. */
const WIRE = "--agy-wire";
const TERMINAL_WIRE = "interactive";
/**
 * Flags whose value is a word: written bare they take none, so the value reader refuses them by name. A launcher's
 * flags are among them: one written bare was still given, and is read as said in no usable way, never as not said.
 */
const WORD_FLAGS = new Set([PEER_SOCKET, WIRE, ...LAUNCHER_FLAGS]);
/** What a launcher may still say of a session the bridge kept itself. AGY keeps its own, so nothing is done with it. */
const UNUSED_FLAGS = [
  "--agy-mcp-share",
  "--agy-compact-at",
  "--agy-own-mcp-config",
  "--agy-schedule-owner",
  "--extra-settings",
];

const AGY_FLAGS = new Set([PEER_SOCKET, WIRE, AGY_BIN, "--agy-prefix", ...LAUNCHER_FLAGS, ...UNUSED_FLAGS]);
const CODEX_FLAGS = new Set(["--codex-bin", "--codex-prefix"]);

/** What the launcher that started the translator said of itself (`acp-launcher-identity.policy.ts`) is part of it. */
interface AcpBridgeConfig extends Partial<LauncherSaid> {
  readonly prefix: string;
  readonly binary: string;
  /**
   * A launcher started this translator in place of a program (`--stands-in-for`, which only a launcher passes), and
   * kills it a few seconds after SIGTERM at a model swap (`pipe-child-stop.service.ts`).
   */
  readonly isLaunched: boolean;
  /** What a launcher said of the daemon holding this seat, and `undefined` when none said anything. */
  readonly peerSocket: PeerSocketMode | undefined;
  readonly restArgv: readonly string[];
}

interface CodexBridgeConfig {
  readonly prefix: string;
  readonly binary: string;
  readonly restArgv: readonly string[];
}

/** With no home folder known, `raw` stays as written: `~/bin/agy` must not become `/bin/agy`, another program. */
function pathUnderHome(raw: string, homeDir: string | undefined): string {
  if (homeDir === undefined || homeDir.length === 0) {
    return raw;
  }
  return expandHomePath(raw, homeDir);
}

function isStandInFlag(arg: string | undefined): boolean {
  return arg === STAND_IN_FLAG || arg?.startsWith(`${STAND_IN_FLAG}=`) === true;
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

/** Refuses a way of speaking to AGY that there is no more, and says what there is. */
function checkWire(values: ReadonlyMap<string, readonly string[]>): void {
  const other = values.get(WIRE)?.find((wire) => wire !== TERMINAL_WIRE);
  if (other !== undefined) {
    throw new Error(
      `--agy-wire=${other} is no more: AGY runs on its own terminal, and the bridge speaks as Claude Code does. Leave --agy-wire out`,
    );
  }
}

function peerSocketModeOf(values: ReadonlyMap<string, readonly string[]>): PeerSocketMode | undefined {
  let mode: PeerSocketMode | undefined;
  for (const value of values.get(PEER_SOCKET) ?? []) {
    if (value !== "on" && value !== "off") {
      throw new Error("--peer-socket must be on or off");
    }
    mode = value;
  }
  return mode;
}

function parseAcpBridgeConfig(argv: readonly string[], homeDir?: string | undefined): AcpBridgeConfig {
  const { values, restArgv, boundary } = extractBridgeFlags(argv, AGY_FLAGS);
  checkWire(values);
  return {
    prefix: lastNonBlank(values.get("--agy-prefix")) ?? MODEL_PREFIX,
    binary: pathUnderHome(lastNonBlank(values.get(AGY_BIN)) ?? DEFAULT_AGY_BINARY, homeDir),
    // Only the boundary the translator's own flags end at: past `--`, a `--stands-in-for` is an operand's text.
    isLaunched: isStandInFlag(boundary),
    peerSocket: peerSocketModeOf(values),
    ...launcherSaidOf(values),
    restArgv,
  };
}

function parseCodexBridgeConfig(argv: readonly string[], homeDir?: string | undefined): CodexBridgeConfig {
  const { values, restArgv } = extractBridgeFlags(argv, CODEX_FLAGS);
  const rawBin = lastNonBlank(values.get("--codex-bin")) ?? DEFAULT_CODEX_BINARY;
  return {
    prefix: lastNonBlank(values.get("--codex-prefix")) ?? DEFAULT_CODEX_PREFIX,
    binary: pathUnderHome(rawBin, homeDir),
    restArgv,
  };
}

export type { AcpBridgeConfig, CodexBridgeConfig };
export { parseAcpBridgeConfig, parseCodexBridgeConfig };
