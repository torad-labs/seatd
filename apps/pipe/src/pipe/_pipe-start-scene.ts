import type { JsonObject } from "@seatd/protocol/json-value.types";
import { TRANSLATOR } from "./_pipe-switch-scene.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * What the `start_session` model tests share (32-pipe-seats.md section 2.1): two Desktop sessions, the one that asks
 * and the one it starts, the launch Desktop gives each, the picker's list, and an intent as the asking session's
 * launcher leaves it.
 */

const ASKER = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const CHILD = "local_7d1f0c52-9b1e-4a36-8a55-0e1f6f0a9c11";
const TITLE = "Audit the pipe's start path";
const NOW_MS = 1_800_000_000_000;
const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-5-5";
const NEON = "claude-antigravity--gem-4-neon";
const CARBON = "claude-antigravity--gem-4-carbon";
const SOL = "claude-oai--6.2-sol";
/** A model as Desktop names it on a launch whose picker row prefers the 1M window. */
const FABLE_LAUNCH = "claude-fable-5-2[1m]";
const NEON_LAUNCH = "claude-antigravity--gem-4-neon[1m]";
const OPUS_TAGGED = "claude-opus-5-5[1m]";
const INTENT_LIFE_MS = 60_000;
const PICKER = [OPUS, "claude-sonnet-5-5", FABLE, SOL, NEON, CARBON] as const;
/** Desktop's own cap on one model's effort, as it hands it to every launch. */
const CARBON_MAX_EFFORT = "high";
const NOTES_ROOT = "/home/user/.config/Claude/side-session-notes";
const CODEX_ARGS = ["--codex"] as const;
/** The two translators a Desktop seat switches to: `agy` for Gemini models and Codex for GPT models. */
const SWITCHES: readonly JsonObject[] = [
  {
    prefix: "claude-antigravity--",
    translator: TRANSLATOR,
    translatorArgs: ["--acp"],
    standInFlag: "--stands-in-for",
  },
  {
    prefix: "claude-oai--",
    translator: TRANSLATOR,
    translatorArgs: [...CODEX_ARGS],
    standInFlag: "--stands-in-for",
  },
];

/** The launch Desktop gives a session's program: its model and effort, its mode, the picker's list and its notes. */
function desktopArgs(launch: {
  readonly model: string;
  readonly effort?: string;
  readonly mode?: string;
  readonly notes?: readonly string[];
  readonly more?: readonly string[];
}): string[] {
  return [
    "--input-format",
    "stream-json",
    `--model=${launch.model}`,
    `--effort=${launch.effort ?? "high"}`,
    `--permission-mode=${launch.mode ?? "bypassPermissions"}`,
    "--managed-settings",
    JSON.stringify({ availableModels: PICKER, availableModelsMatch: "exact" }),
    "--settings",
    JSON.stringify({ modelSettings: { [CARBON]: { maxEffortLevel: CARBON_MAX_EFFORT } } }),
    ...(launch.notes ?? [ASKER]).map((session) => `--add-dir=${NOTES_ROOT}/${session}`),
    ...(launch.more ?? []),
  ];
}

/** Leaves an intent in `store` as the asking session's launcher does, bypass mode and all, changed by `more`. */
function leaveIntent(store: StartRecordStore, more: JsonObject = {}): void {
  const intent = {
    asker: ASKER,
    family: [ASKER],
    askerModel: FABLE,
    askerEffort: "high",
    canApply: true,
    title: TITLE,
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + INTENT_LIFE_MS,
    ...more,
  };
  store.write(`i.${intent.asker}.${crypto.randomUUID()}.json`, JSON.stringify(intent));
}

/** The one claim in `store`, as the new session's launcher left it. */
function claimIn(store: StartRecordStore): JsonObject | undefined {
  const [name] = store.names().filter((kept) => kept.startsWith("c."));
  const parsed: unknown = JSON.parse(store.read(name ?? "") ?? "null");
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return Object.fromEntries(Object.entries(parsed));
  }
  return undefined;
}

export {
  ASKER,
  CARBON,
  CARBON_MAX_EFFORT,
  CHILD,
  CODEX_ARGS,
  claimIn,
  desktopArgs,
  FABLE,
  FABLE_LAUNCH,
  leaveIntent,
  NEON,
  NEON_LAUNCH,
  NOTES_ROOT,
  NOW_MS,
  OPUS,
  OPUS_TAGGED,
  PICKER,
  SOL,
  SWITCHES,
  TITLE,
};
