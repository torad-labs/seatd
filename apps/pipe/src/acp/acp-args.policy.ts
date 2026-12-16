import type { AgyModelEntry, AgyRoster, ClaudeLaunchArgs, JsonRecord } from "./acp.types.ts";
import {
  ADD_DIR_FLAG,
  collectFlagValues,
  lastNonBlank,
  MCP_CONFIG_FLAG,
  STAND_IN_FLAG,
  selectorsIn,
} from "./acp-claude-flags.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Pure parsing for `seatd-pipe --acp`: Desktop's `claude` CLI flags (their values are collected in
 * `acp-claude-flags.policy.ts`), readable model name mapping between Claude
 * Desktop's picker (`claude-antigravity--gem-4-neon[1m]`) and `agy`'s upstream model ids (`gemini-4-neon`),
 * ACP roster parsing, and Claude Code's project-folder slugging (Desktop 6.28899.2 `sf`).
 */

const DEFAULT_PERMISSION_MODE = "default";
const DEFAULT_VERSION = "2.1.330";
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const MODEL_PREFIX = "claude-antigravity--";
const MAX_FOLDER_CHARS = 200;
const HASH_RADIX = 36;
const HASH_MULTIPLIER = 31;
const PREFIX_SEPARATOR = "--";
const SEMVER_PART = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;
const STRICT_SEMVER = /^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)$/u;
const TIER_SUFFIX = /\[\d+[km]\]$/iu;
const NON_PROJECT_CHARS = /[^a-zA-Z0-9]/gu;
const OTHER_LAB_PATTERN =
  /ark-code|astron|command-r|deepseek|doubao|gemini|gemma|glm|gpt|grok|hermes|hy3|kimi|lfm|\bling\b|llama|longcat|mimo|minimax|mistral|mixtral|moonshot|nemotron|openai|phi-|qianfan|qwen|tc-code|\bunic\b|yi-|stepfun|step-3|seed-|bytedance|hunyuan|granite|amazon\.nova|nova-|devstral|ministral|ernie|codex|arcee|trinity|abab|phi\d|\bk2\.|\bm2\.|jamba|arctic|solar|mercury|zamba|kat-coder|\bds-|dpsk/giu;
const CLAUDE_WORDS = ["claude", "sonnet", "opus", "haiku", "fable", "mythos", "anthropic"] as const;
const TIER_ALIAS = /^(?:sonnet|opus|haiku|fable|mythos)(?:-[\d.]+)?$/u;
const NEUTRAL_LABS: Readonly<Record<string, string>> = {
  gpt: "oai",
  openai: "oai",
  codex: "oai",
  grok: "xai",
  kimi: "moon",
  moonshot: "moon",
  deepseek: "dseek",
  dpsk: "dseek",
  glm: "zai",
  gemini: "gem",
  gemma: "gem",
  qwen: "qw",
  llama: "lla",
  minimax: "mmx",
  nemotron: "nemo",
  mistral: "mist",
  mixtral: "mixt",
  devstral: "devst",
  ministral: "minist",
};

function versionFromStandIn(path: string | undefined): string | undefined {
  if (path === undefined) {
    return undefined;
  }
  return path.split("/").findLast((segment) => SEMVER_PART.test(segment));
}

function compareSemverParts(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

/** Picks the highest `X.Y.Z` semver string from `candidates`, or undefined when none match. */
function highestSemverOf(candidates: readonly string[]): string | undefined {
  let bestVersion: string | undefined;
  let bestParts: readonly [number, number, number] | undefined;
  for (const candidate of candidates) {
    const matched = STRICT_SEMVER.exec(candidate.trim());
    if (matched?.groups !== undefined) {
      const [version] = matched;
      const parts: readonly [number, number, number] = [
        Number(matched.groups.major),
        Number(matched.groups.minor),
        Number(matched.groups.patch),
      ];
      if (bestParts === undefined || compareSemverParts(parts, bestParts) > 0) {
        bestParts = parts;
        bestVersion = version;
      }
    }
  }
  return bestVersion;
}

/** Extracts the semver segment from `--stands-in-for` in `args`, if present. */
function standInVersionOf(args: readonly string[]): string | undefined {
  return versionFromStandIn(lastNonBlank(collectFlagValues(args).get(STAND_IN_FLAG)));
}

/** Parses the flags Desktop gives `claude` into the fields `seatd-pipe --acp` uses. */
function parseClaudeArgs(
  args: readonly string[],
  options?: { readonly fallbackVersion?: string | undefined },
): ClaudeLaunchArgs {
  const collected = collectFlagValues(args);
  const standIn = versionFromStandIn(lastNonBlank(collected.get(STAND_IN_FLAG)));
  const { resume, sessionId } = selectorsIn(collected, args);
  return {
    model: lastNonBlank(collected.get("--model")),
    resume,
    sessionId,
    permissionMode: lastNonBlank(collected.get("--permission-mode")) ?? DEFAULT_PERMISSION_MODE,
    effort: lastNonBlank(collected.get("--effort")),
    addDirs: (collected.get(ADD_DIR_FLAG) ?? []).filter((dir) => dir.trim().length > 0),
    version: standIn ?? options?.fallbackVersion ?? DEFAULT_VERSION,
    mcpConfigs: (collected.get(MCP_CONFIG_FLAG) ?? []).filter((entry) => entry.trim().length > 0),
  };
}

/** Whether Claude Desktop keeps a model id as its own (matches `ClientModelNames.kept`). */
function isKeptClaudeModel(id: string): boolean {
  const lower = id.toLowerCase();
  OTHER_LAB_PATTERN.lastIndex = 0;
  if (OTHER_LAB_PATTERN.test(lower)) {
    return false;
  }
  if (TIER_ALIAS.test(lower)) {
    return true;
  }
  return CLAUDE_WORDS.some((word) => lower.includes(word));
}

function neutralizeLabs(text: string): string {
  OTHER_LAB_PATTERN.lastIndex = 0;
  return text.replace(OTHER_LAB_PATTERN, (matched) => {
    const key = matched.toLowerCase();
    const mapped = NEUTRAL_LABS[key];
    if (mapped !== undefined) {
      return mapped;
    }
    return `${matched.slice(0, 1)}_${matched.slice(1)}`;
  });
}

/** Turns an upstream `agy` model id into Desktop's picker value (`claude-antigravity--gem-4-neon`). */
function desktopModelOf(upstreamId: string, prefix: string = MODEL_PREFIX): string {
  return `${prefix}${neutralizeLabs(upstreamId)}`;
}

/** Resolves a Desktop model name (`claude-antigravity--gem-4-neon[1m]`) back to `agy`'s upstream id. */
function upstreamModelOf(
  desktopModel: string,
  roster: AgyRoster | undefined,
  prefix: string = MODEL_PREFIX,
): string {
  const stripped = desktopModel.replace(TIER_SUFFIX, "");
  if (roster !== undefined) {
    for (const entry of roster.models) {
      if (desktopModelOf(entry.id, prefix) === stripped || entry.id === stripped) {
        return entry.id;
      }
    }
  }
  const separator = stripped.indexOf(PREFIX_SEPARATOR);
  if (separator !== -1) {
    return stripped.slice(separator + PREFIX_SEPARATOR.length);
  }
  return stripped;
}

function optionPairsOf(option: JsonRecord | undefined): readonly (readonly [string, string])[] {
  const pairs: (readonly [string, string])[] = [];
  for (const entry of arrayField(option, "options")) {
    if (isJsonRecord(entry)) {
      const id = stringField(entry, "value");
      if (id !== undefined) {
        pairs.push([id, stringField(entry, "name") ?? id]);
      }
    }
  }
  return pairs;
}

/** Reads `agy`'s `session/new` answer into the filtered model roster Desktop lists. */
function rosterOfSession(result: JsonRecord, contextWindow: number = DEFAULT_CONTEXT_WINDOW): AgyRoster {
  const options = arrayField(result, "configOptions").filter(isJsonRecord);
  const modelOption = options.find((opt) => stringField(opt, "id") === "model");
  const thoughtOption = options.find((opt) => stringField(opt, "id") === "thought_level");
  const levels = optionPairsOf(thoughtOption).map(([level]) => level);
  const availableIds = new Set(
    arrayField(recordField(result, "models"), "availableModels")
      .filter(isJsonRecord)
      .flatMap((entry) => stringField(entry, "modelId") ?? []),
  );
  const startsAt = stringField(thoughtOption, "currentValue");
  const models: AgyModelEntry[] = [];
  for (const [id, label] of optionPairsOf(modelOption)) {
    if (!isKeptClaudeModel(id)) {
      const efforts = levels.filter((level) => availableIds.has(`${id}-${level}`));
      let defaultEffort: string | undefined;
      if (startsAt !== undefined && efforts.includes(startsAt)) {
        defaultEffort = startsAt;
      }
      models.push({ id, label, efforts, defaultEffort });
    }
  }
  return { models, contextWindow, current: stringField(modelOption, "currentValue") };
}

/** Java 32-bit `String.hashCode()` matching Claude Desktop 6.28899.2's project folder hash. */
function javaHashCode(text: string): number {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash, HASH_MULTIPLIER) + text.charCodeAt(index);
    hash = Math.trunc(hash);
  }
  return hash;
}

/** Encodes `cwd` into Claude's `<config>/projects/<slug>` folder name (exact Desktop 6.28899.2 `sf`). */
function claudeProjectFolderOf(cwd: string): string {
  const slug = cwd.replace(NON_PROJECT_CHARS, "-");
  if (slug.length <= MAX_FOLDER_CHARS) {
    return slug;
  }
  const hashed = Math.abs(javaHashCode(cwd)).toString(HASH_RADIX);
  return `${slug.slice(0, MAX_FOLDER_CHARS)}-${hashed}`;
}

export {
  claudeProjectFolderOf,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_PERMISSION_MODE,
  DEFAULT_VERSION,
  desktopModelOf,
  highestSemverOf,
  isKeptClaudeModel,
  MODEL_PREFIX,
  parseClaudeArgs,
  rosterOfSession,
  standInVersionOf,
  upstreamModelOf,
};
