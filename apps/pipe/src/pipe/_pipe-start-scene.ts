import type { JsonObject } from "@seatd/protocol/json-value.types";
import { TRANSLATOR } from "./_pipe-switch-scene.ts";
import { CLAIM_TTL_MS, type StartClaim, type StartIntent } from "./pipe-start-intent.policy.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * What the `start_session` model tests share: two Desktop sessions, the one that asks and the one it starts, the
 * launch Desktop gives each, the picker's list, and an intent as the asking session's launcher leaves it.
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
    translatorArgs: ["--agy"],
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

const CARD = "task_ab12cd34";

/** What a call asked, as the asking session's launcher writes it: bypass mode and all, changed by `more`. */
function askedBy(more: JsonObject): JsonObject {
  return {
    asker: ASKER,
    family: [ASKER],
    askerModel: FABLE,
    askerEffort: "high",
    canApply: true,
    title: TITLE,
    isFromCard: false,
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + INTENT_LIFE_MS,
    ...more,
  };
}

/** What a direct call for OPUS asked, as a new session's launcher reads it, changed by `more`. */
function askedIntent(more: Partial<StartIntent> = {}): StartIntent {
  return {
    asker: ASKER,
    family: [ASKER],
    askerModel: FABLE,
    askerEffort: "high",
    canApply: true,
    title: TITLE,
    model: OPUS,
    effort: undefined,
    isFromCard: false,
    madeAtMs: NOW_MS,
    expiresAtMs: NOW_MS + INTENT_LIFE_MS,
    ...more,
  };
}

/** What a new session's launcher claims once it put OPUS in place of FABLE, changed by `more`. */
function claimWith(more: Partial<StartClaim> = {}): StartClaim {
  return {
    asker: ASKER,
    child: CHILD,
    runsOn: OPUS,
    runsAt: "high",
    setModel: OPUS,
    setEffort: undefined,
    insteadOf: FABLE,
    canApply: true,
    askedModel: OPUS,
    askedEffort: undefined,
    expiresAtMs: NOW_MS + CLAIM_TTL_MS,
    ...more,
  };
}

/** Leaves in `store` what a call asked, addressed to the new session as its caller's launcher addresses it. */
function leaveAddressed(store: StartRecordStore, more: JsonObject): void {
  store.write(`a.${ASKER}.${CHILD}.json`, JSON.stringify(askedBy(more)));
}

/** Leaves in `store` what a proposal asked, kept under `card` as the proposing session's launcher keeps it. */
function leaveCard(store: StartRecordStore, more: JsonObject = {}, card: string = CARD): void {
  store.write(`k.${ASKER}.${card}.json`, JSON.stringify(askedBy({ isFromCard: true, ...more })));
}

/** Leaves in `store` the notice of a call Desktop has not answered, as the calling session's launcher leaves it. */
function leaveNotice(store: StartRecordStore, more: JsonObject = {}, asker: string = ASKER): void {
  store.write(`n.${asker}.call-1.json`, JSON.stringify(askedBy({ asker, family: [asker, ASKER], ...more })));
}

/** Every record `store` holds but the marks sessions leave of their own first launch. */
function leftIn(store: StartRecordStore): readonly string[] {
  return store.names().filter((name) => !name.startsWith("s."));
}

/** The records of one kind kept in `store`, by the letter their names open with. */
function kept(
  store: StartRecordStore,
  kind: "n" | "a" | "k" | "c" | "s" | "m",
): Readonly<Record<string, unknown>>[] {
  return store
    .names()
    .filter((name) => name.startsWith(`${kind}.`))
    .flatMap((name) => {
      const parsed: unknown = JSON.parse(store.read(name) ?? "null");
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return [Object.fromEntries(Object.entries(parsed))];
      }
      return [];
    });
}

/** The one claim in `store`, as the new session's launcher left it. */
function claimIn(store: StartRecordStore): Readonly<Record<string, unknown>> | undefined {
  return kept(store, "c")[0];
}

export {
  ASKER,
  askedIntent,
  CARBON,
  CARBON_MAX_EFFORT,
  CARD,
  CHILD,
  CODEX_ARGS,
  claimIn,
  claimWith,
  desktopArgs,
  FABLE,
  FABLE_LAUNCH,
  kept,
  leaveAddressed,
  leaveCard,
  leaveNotice,
  leftIn,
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
