import {
  argumentsOf,
  isJsonObjectValue,
  optionalStringField,
  rawField,
  requireStringField,
  strictOptionalStringArrayField,
  stringArrayField,
  stringRecordField,
} from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { parseSeatPlacement, type SeatPlacement } from "./seat-placement.ts";
import { parseSpawnOptions, type SpawnOptions } from "./spawn-options.ts";

/** A label key: 1 to 64 letters, digits, `.`, `_`, `-`, `:` and `/`. */
const LABEL_KEY_PATTERN = /^[A-Za-z0-9._:/-]{1,64}$/u;

/** The prefix protocol 1's `policyLineage` fields take as label keys: `policyLineage.modelId` and so on. */
const POLICY_LINEAGE_LABEL_PREFIX = "policyLineage.";

/**
 * A UTF-16 surrogate that is not half of a pair. In `u` mode a pair reads as one code point past the
 * BMP, so only a lone half matches, and `search` answers its UTF-16 index.
 */
const LONE_SURROGATE_PATTERN = /\p{Cs}/u;

/**
 * A new episode's label as sent, refused when it holds a lone surrogate (19-contracts.md section 3.2). The
 * daemon's store reads one back as three U+FFFD, so the episode would hold another label after a restart
 * than the one it was spawned under. `subject` names the field in the reason, which places the surrogate
 * rather than echoing the value.
 */
function refuseLoneSurrogate(subject: string, value: string): ParseResult<string> {
  const index = value.search(LONE_SURROGATE_PATTERN);
  if (index === -1) {
    return ok(value);
  }
  return malformed(`${subject} holds a lone UTF-16 surrogate at index ${index}`);
}

/** Protocol 1's `episodeLabel` as sent: any string, as the legacy took, but one holding no lone surrogate. */
function parseSentEpisodeLabel(args: JsonObject): ParseResult<string | undefined> {
  const sent = optionalStringField(args, EPISODE_LABEL_KEY);
  if (sent === undefined) {
    return ok(undefined);
  }
  return refuseLoneSurrogate(EPISODE_LABEL_KEY, sent);
}

/**
 * Protocol 1's `policyLineage`, its fields in the order sent: an object of the six known keys
 * with non-blank string values, sent only with an episode label (`server/Dispatch.kt:399-423`).
 */
function parsePolicyLineage(
  args: JsonObject,
  episodeLabel: string | undefined,
): ParseResult<ReadonlyMap<string, string>> {
  const raw = rawField(args, "policyLineage");
  if (raw === undefined || raw === null) {
    return ok(new Map());
  }
  if (episodeLabel === undefined) {
    return malformed("policyLineage requires episodeLabel — lineage keys off the episode");
  }
  if (!isJsonObjectValue(raw)) {
    return malformed("policyLineage must be an object");
  }
  const lineage = new Map<string, string>();
  for (const [key, value] of Object.entries(raw)) {
    if (!POLICY_LINEAGE_KEYS.includes(key)) {
      return malformed(`unknown policyLineage field: ${key}`);
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      return malformed(`policyLineage.${key} must be a non-blank string`);
    }
    lineage.set(key, value);
  }
  return ok(lineage);
}

/**
 * `labels` as sent: at most 32 entries, each key 1 to 64 letters, digits, `.`, `_`, `-`, `:` and
 * `/`, each value a string of 1 to 1024 characters (17-evaluation-layer.md section 1.1) holding no
 * lone surrogate. Only `labels.episodeLabel` reaches the store's label column, but every value is held
 * to that rule alike. A Map, so a key such as `__proto__` stays a key and never reaches an object's
 * prototype.
 */
function parseLabels(args: JsonObject): ParseResult<Map<string, string>> {
  const raw = rawField(args, "labels");
  if (raw === undefined || raw === null) {
    return ok(new Map());
  }
  if (!isJsonObjectValue(raw)) {
    return malformed("labels must be an object");
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_LABELS) {
    return malformed(`labels holds ${entries.length} entries, more than ${MAX_LABELS}`);
  }
  const labels = new Map<string, string>();
  for (const [key, value] of entries) {
    if (!LABEL_KEY_PATTERN.test(key)) {
      return malformed(
        `label key ${JSON.stringify(key)} is not 1 to 64 letters, digits, '.', '_', '-', ':' or '/'`,
      );
    }
    const checked = parseLabelValue(`label ${key}`, value);
    if (!checked.ok) {
      return checked;
    }
    const kept = refuseLoneSurrogate(`label ${key}`, checked.value);
    if (!kept.ok) {
      return kept;
    }
    labels.set(key, kept.value);
  }
  return ok(labels);
}

/**
 * Sets a protocol 1 field's label, which `labels` may also name when the two agree. The reason
 * names the label as sent and the field it disagrees with.
 */
function mapIntoLabels(
  labels: Map<string, string>,
  entry: { readonly key: string; readonly value: string; readonly field: string },
): ParseResult<void> {
  const sent = labels.get(entry.key);
  if (sent !== undefined && sent !== entry.value) {
    return malformed(`labels.${entry.key} disagrees with ${entry.field}`);
  }
  labels.set(entry.key, entry.value);
  return ok(undefined);
}

/** Sets protocol 1's `episodeLabel`, when one was sent, as the label it maps to. */
function mapSentEpisodeLabel(
  labels: Map<string, string>,
  sentEpisodeLabel: string | undefined,
): ParseResult<void> {
  if (sentEpisodeLabel === undefined) {
    return ok(undefined);
  }
  return mapIntoLabels(labels, { key: EPISODE_LABEL_KEY, value: sentEpisodeLabel, field: "episodeLabel" });
}

/** Sets each field of protocol 1's `policyLineage` as the label it maps to, stopping at the first that disagrees. */
function mapPolicyLineageIntoLabels(
  labels: Map<string, string>,
  lineage: ReadonlyMap<string, string>,
): ParseResult<void> {
  for (const [key, value] of lineage) {
    const mapped = mapIntoLabels(labels, {
      key: `${POLICY_LINEAGE_LABEL_PREFIX}${key}`,
      value,
      field: `policyLineage.${key}`,
    });
    if (!mapped.ok) {
      return mapped;
    }
  }
  return ok(undefined);
}

/** A blank or absent model takes the lineage's model id, when there is one. */
function spawnModel(model: string | undefined, lineageModelId: string | undefined): string | undefined {
  const isModelBlank = model === undefined || model.trim().length === 0;
  if (isModelBlank && lineageModelId !== undefined) {
    return lineageModelId;
  }
  return model;
}

/** The options a spawn may ask, behind `spawn-options`, and its group and caps, behind `seat-groups`. */
function parseOptionsAndPlacement(present: JsonObject): ParseResult<SpawnOptions & SeatPlacement> {
  const options = parseSpawnOptions(present);
  if (!options.ok) {
    return options;
  }
  const placement = parseSeatPlacement(present);
  if (!placement.ok) {
    return placement;
  }
  return ok({ ...options.value, ...placement.value });
}

/** The closed set of policy lineage fields (`server/Dispatch.kt:391`). */
export const POLICY_LINEAGE_KEYS: readonly string[] = Object.freeze([
  "modelId",
  "baseSha",
  "gateHash",
  "rulesHash",
  "seatdHash",
  "seed",
]);

/** The most entries a spawn's `labels` may hold as sent (17-evaluation-layer.md section 1.1). */
export const MAX_LABELS = 32;

/** The longest a label value may be, in characters. */
export const MAX_LABEL_VALUE_LENGTH = 1024;

/** The label key protocol 1's `episodeLabel` maps to, the one key the daemon's core reads. */
export const EPISODE_LABEL_KEY = "episodeLabel";

/**
 * Protocol 1's fields, and, behind `spawn-options`, the options a spawn may also ask (`spawn-options.ts`), and behind
 * `seat-groups`, the group the seat runs in and its own caps (`seat-placement.ts`).
 */
export interface SpawnArguments extends SpawnOptions, SeatPlacement {
  readonly seat: string;
  readonly provider: string;
  /** Defaults to `.`, as the legacy's `?: "."` does (`server/Dispatch.kt:624`). */
  readonly workDir: string;
  /** The episode label, from `episodeLabel` or `labels.episodeLabel`, which agree when both are sent. */
  readonly episodeLabel: string | undefined;
  /**
   * The one opaque label map the episode is stamped with: `labels` as sent, with protocol 1's
   * `episodeLabel` and `policyLineage` fields mapped into it (17-evaluation-layer.md section 1.2).
   */
  readonly labels: Readonly<Record<string, string>>;
  readonly extraArgs: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** `model` when it is non-blank, else `policyLineage.modelId` when protocol 1 sent one. */
  readonly model: string | undefined;
}

/**
 * A label value: a string of 1 to 1024 characters (17-evaluation-layer.md section 1.1). `subject`
 * names what was sent, in the refusal's reason.
 */
export function parseLabelValue(subject: string, value: JsonValue): ParseResult<string> {
  if (typeof value === "string") {
    // Characters, not UTF-16 units: a value of 1024 emoji is as long as one of 1024 letters.
    const characters = Array.from(value).length;
    if (characters > 0 && characters <= MAX_LABEL_VALUE_LENGTH) {
      return ok(value);
    }
  }
  return malformed(`${subject} must be a string of 1 to ${MAX_LABEL_VALUE_LENGTH} characters`);
}

/**
 * The legacy's order is seat, provider, workDir, episodeLabel, then the lineage. `labels` is read
 * before the lineage, because an episode label sent only as `labels.episodeLabel` satisfies the
 * lineage's need for one, and protocol 1's fields are then mapped into the one map.
 */
export function parseSpawn(args: JsonObject | undefined): ParseResult<SpawnArguments> {
  const launch = launchArguments(argumentsOf(args));
  if (!launch.ok) {
    return launch;
  }
  const present = launch.value;
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const provider = requireStringField(present, "provider");
  if (!provider.ok) {
    return provider;
  }
  const sentEpisodeLabel = parseSentEpisodeLabel(present);
  if (!sentEpisodeLabel.ok) {
    return sentEpisodeLabel;
  }
  const labels = parseLabels(present);
  if (!labels.ok) {
    return labels;
  }
  const mappedEpisodeLabel = mapSentEpisodeLabel(labels.value, sentEpisodeLabel.value);
  if (!mappedEpisodeLabel.ok) {
    return mappedEpisodeLabel;
  }
  const episodeLabel = labels.value.get(EPISODE_LABEL_KEY);
  const policyLineage = parsePolicyLineage(present, episodeLabel);
  if (!policyLineage.ok) {
    return policyLineage;
  }
  const mappedLineage = mapPolicyLineageIntoLabels(labels.value, policyLineage.value);
  if (!mappedLineage.ok) {
    return mappedLineage;
  }
  const extraArgs = stringArrayField(present, "extraArgs");
  if (!extraArgs.ok) {
    return extraArgs;
  }
  const env = stringRecordField(present, "env");
  if (!env.ok) {
    return env;
  }
  const options = parseOptionsAndPlacement(present);
  if (!options.ok) {
    return options;
  }
  const model = optionalStringField(present, "model");
  // A blank or absent model takes protocol 1's lineage model id, which the seat then sees as
  // SEATD_SEAT_MODEL and TORAD_SEAT_MODEL (`server/Dispatch.kt:374-385`). A modelId sent only in
  // `labels` sets nothing.
  const lineageModelId = policyLineage.value.get("modelId");
  return ok({
    seat: seat.value,
    provider: provider.value,
    workDir: optionalStringField(present, "workDir") ?? ".",
    episodeLabel,
    labels: Object.fromEntries(labels.value),
    extraArgs: extraArgs.value,
    env: env.value,
    model: spawnModel(model, lineageModelId),
    ...options.value,
  });
}

/** Literal argv includes the executable. Legacy provider/extraArgs remains accepted. */
export function launchArguments(args: JsonObject): ParseResult<JsonObject> {
  const argv = strictOptionalStringArrayField(args, "argv");
  if (!argv.ok) {
    return argv;
  }
  if (argv.value === undefined) {
    return ok(args);
  }
  const [executable] = argv.value;
  if (executable === undefined || executable.length === 0) {
    return malformed("argv must contain an executable");
  }
  if (argv.value.some((argument) => argument.includes("\0"))) {
    return malformed("argv contains NUL");
  }
  return ok({ ...args, provider: executable, extraArgs: argv.value.slice(1) });
}
