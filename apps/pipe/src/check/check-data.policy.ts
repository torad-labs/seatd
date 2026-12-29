import { isJsonRecord, recordField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { forgetProblems } from "./check-conversation.policy.ts";
import type {
  AgentCheck,
  Anchor,
  CheckMessage,
  RecordRule,
  ScenarioName,
  ScenarioWords,
} from "./check-data.types.ts";
import {
  type FieldReader,
  millisecondsOf,
  nestedOf,
  optionalMillisecondsOf,
  optionalTextOf,
  stringMapOf,
  switchOf,
  textListOf,
  textOf,
  textWithMarkerOf,
} from "./check-fields.policy.ts";
import { acceptedProfiles } from "./check-profiles.policy.ts";

/*
 * An agent check's data as `seatd-pipe --check` reads it. The built-in checks (`check-defaults.json`) are keyed by the
 * harness id the harness map names (`antigravity`). An operator's `harness-profiles.json` overrides one where the
 * harness is described, in a profile's `pipeHarnessMap.harnesses.<id>.check`, field by field as every profile field
 * is: objects merge, anything else replaces, and `null` removes the check. The file is read on every run, so a change
 * needs no reload and no seatd release.
 */

const SCENARIO_NAMES: readonly ScenarioName[] = [
  "replyEndsTurn",
  "parallelCommands",
  "midTurnForeground",
  "midTurnBackground",
  "midTurnWaiting",
  "midTurnThinking",
  "sendNow",
  "heldAtStop",
  "exitHolding",
  "changeMidTurn",
  "changeBackground",
  "changeSubagent",
  "changeStopTask",
  "changeEndlessNow",
  "changeEndlessKeep",
  "changeEndlessWait",
  "startsSession",
];
const ANCHORS: readonly Anchor[] = ["firstCommand", "background", "afterBackground", "ownCommand"];
const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Every agent check that reads whole, by harness id, and what made any other one unusable. */
interface AgentChecks {
  readonly checks: Readonly<Record<string, AgentCheck>>;
  readonly problems: readonly string[];
}

/** `patch` laid over `base` as a profiles file overrides a profile: objects merge, anything else replaces. */
function mergeFields(base: JsonRecord, patch: JsonRecord): JsonRecord {
  const merged: Record<string, JsonRecord[string]> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (!UNSAFE_KEYS.has(key)) {
      const before = merged[key];
      merged[key] = value;
      if (isJsonRecord(value) && isJsonRecord(before)) {
        merged[key] = mergeFields(before, value);
      }
    }
  }
  return merged;
}

/** What one profile's harness entry says of its check: a record to merge, null to remove it, or nothing. */
function overrideOf(harness: unknown): JsonRecord | null | undefined {
  if (harness === null) {
    return null;
  }
  if (!isJsonRecord(harness)) {
    return undefined;
  }
  const { check } = harness;
  if (check === null || isJsonRecord(check)) {
    return check;
  }
  return undefined;
}

/** The check overrides a profiles file names, by harness id, later profiles laid over earlier ones. */
function overridesIn(profiles: unknown): ReadonlyMap<string, JsonRecord | null> {
  const found = new Map<string, JsonRecord | null>();
  if (!Array.isArray(profiles)) {
    return found;
  }
  for (const profile of profiles) {
    const harnesses = recordField(recordField(profile, "pipeHarnessMap"), "harnesses") ?? {};
    for (const [id, harness] of Object.entries(harnesses)) {
      const override = overrideOf(harness);
      const before = found.get(id);
      if (isJsonRecord(override) && isJsonRecord(before)) {
        found.set(id, mergeFields(before, override));
      } else if (override !== undefined) {
        found.set(id, override);
      }
    }
  }
  return found;
}

function builtInRaws(builtIn: unknown): Map<string, JsonRecord> {
  const raws = new Map<string, JsonRecord>();
  if (!isJsonRecord(builtIn)) {
    return raws;
  }
  for (const [harness, raw] of Object.entries(builtIn)) {
    if (isJsonRecord(raw)) {
      raws.set(harness, raw);
    }
  }
  return raws;
}

/** By harness, the names of the daemon's profile that ships it, as the built-in data gives them. */
function profileNamesOf(raws: ReadonlyMap<string, JsonRecord>): ReadonlyMap<string, readonly string[]> {
  const names = new Map<string, readonly string[]>();
  for (const [harness, raw] of raws) {
    const { profileNames } = raw;
    if (Array.isArray(profileNames)) {
      names.set(
        harness,
        profileNames.filter((name: unknown): name is string => typeof name === "string"),
      );
    }
  }
  return names;
}

function ruleOf(reader: FieldReader, key: string): RecordRule {
  const nested = nestedOf(reader, key);
  if (nested === undefined) {
    return { match: {}, textField: undefined };
  }
  return { match: stringMapOf(nested, "match"), textField: optionalTextOf(nested, "textField") };
}

function messageOf(reader: FieldReader, key: string): CheckMessage {
  const nested = nestedOf(reader, key);
  if (nested === undefined) {
    return { text: "", reply: "" };
  }
  return { text: textWithMarkerOf(nested, "text"), reply: textOf(nested, "reply") };
}

function anchorOf(reader: FieldReader): Anchor | undefined {
  const raw = reader.record.anchor;
  if (raw === undefined) {
    return undefined;
  }
  const anchor = ANCHORS.find((name) => name === raw);
  if (anchor === undefined) {
    reader.problems.push(`${reader.at}.anchor must be one of ${ANCHORS.join(", ")}`);
  }
  return anchor;
}

function scenarioOf(reader: FieldReader, name: ScenarioName): ScenarioWords {
  const nested = nestedOf(reader, name);
  if (nested === undefined) {
    return { prompt: "", reply: "", anchor: undefined, delayMs: 0, holdMs: 0 };
  }
  return {
    prompt: textWithMarkerOf(nested, "prompt"),
    reply: textOf(nested, "reply"),
    anchor: anchorOf(nested),
    delayMs: optionalMillisecondsOf(nested, "delayMs"),
    holdMs: optionalMillisecondsOf(nested, "holdMs"),
  };
}

function scenariosOf(reader: FieldReader): Readonly<Record<ScenarioName, ScenarioWords>> {
  const nested = nestedOf(reader, "scenarios") ?? { ...reader, record: {} };
  return {
    replyEndsTurn: scenarioOf(nested, "replyEndsTurn"),
    parallelCommands: scenarioOf(nested, "parallelCommands"),
    midTurnForeground: scenarioOf(nested, "midTurnForeground"),
    midTurnBackground: scenarioOf(nested, "midTurnBackground"),
    midTurnWaiting: scenarioOf(nested, "midTurnWaiting"),
    midTurnThinking: scenarioOf(nested, "midTurnThinking"),
    sendNow: scenarioOf(nested, "sendNow"),
    heldAtStop: scenarioOf(nested, "heldAtStop"),
    exitHolding: scenarioOf(nested, "exitHolding"),
    changeMidTurn: scenarioOf(nested, "changeMidTurn"),
    changeBackground: scenarioOf(nested, "changeBackground"),
    changeSubagent: scenarioOf(nested, "changeSubagent"),
    changeStopTask: scenarioOf(nested, "changeStopTask"),
    changeEndlessNow: scenarioOf(nested, "changeEndlessNow"),
    changeEndlessKeep: scenarioOf(nested, "changeEndlessKeep"),
    changeEndlessWait: scenarioOf(nested, "changeEndlessWait"),
    startsSession: scenarioOf(nested, "startsSession"),
  };
}

function timesAndBoundsOf(reader: FieldReader): Pick<AgentCheck, "times" | "bounds"> {
  const times = nestedOf(reader, "times") ?? { ...reader, record: {} };
  const bounds = nestedOf(reader, "bounds") ?? { ...reader, record: {} };
  return {
    times: {
      startMs: millisecondsOf(times, "startMs"),
      scenarioMs: millisecondsOf(times, "scenarioMs"),
      quietMs: millisecondsOf(times, "quietMs"),
      stopMs: millisecondsOf(times, "stopMs"),
      forgetMs: millisecondsOf(times, "forgetMs"),
      sameMomentMs: millisecondsOf(times, "sameMomentMs"),
      heldMs: millisecondsOf(times, "heldMs"),
    },
    bounds: {
      turnEndMs: millisecondsOf(bounds, "turnEndMs"),
      givenMs: millisecondsOf(bounds, "givenMs"),
      readMs: millisecondsOf(bounds, "readMs"),
      afterStepMs: millisecondsOf(bounds, "afterStepMs"),
      readAfterUpdateMs: millisecondsOf(bounds, "readAfterUpdateMs"),
      echoMs: millisecondsOf(bounds, "echoMs"),
      answerMs: millisecondsOf(bounds, "answerMs"),
      broughtUpMs: millisecondsOf(bounds, "broughtUpMs"),
      stoppedMs: millisecondsOf(bounds, "stoppedMs"),
    },
  };
}

/** The delete command the built-in data gives `harness`, which an override may not widen. */
function shippedForgetOf(builtIn: unknown, harness: string): readonly string[] {
  const raw = builtInRaws(builtIn).get(harness);
  if (raw === undefined) {
    return [];
  }
  return textListOf({ at: harness, record: raw, problems: [] }, "forget");
}

/** One harness's check, or what is wrong with it. */
function readAgentCheck(
  harness: string,
  input: { readonly raw: JsonRecord; readonly shippedForget: readonly string[] },
): { check: AgentCheck; problems: readonly string[] } {
  const { raw } = input;
  const reader: FieldReader = { at: `pipeHarnessMap.harnesses.${harness}.check`, record: raw, problems: [] };
  const check: AgentCheck = {
    harness,
    agent: textOf(reader, "agent"),
    isOnInstall: switchOf(reader, "onInstall"),
    isOnAgentChange: switchOf(reader, "onAgentChange"),
    launch: textListOf(reader, "launch"),
    transcript: textOf(reader, "transcript"),
    forget: textListOf(reader, "forget"),
    read: ruleOf(reader, "read"),
    step: ruleOf(reader, "step"),
    stepModelField: textOf(reader, "stepModelField"),
    outOfQuota: textOf(reader, "outOfQuota"),
    backgroundCommand: textOf(reader, "backgroundCommand"),
    backgroundMs: millisecondsOf(reader, "backgroundMs"),
    endlessCommand: textOf(reader, "endlessCommand"),
    ...timesAndBoundsOf(reader),
    next: messageOf(reader, "next"),
    steer: messageOf(reader, "steer"),
    act: messageOf(reader, "act"),
    scenarios: scenariosOf(reader),
  };
  if (!check.transcript.includes("{session}")) {
    reader.problems.push(`${reader.at}.transcript must hold {session}, the agent's conversation id`);
  }
  reader.problems.push(...forgetProblems(reader.at, { forget: check.forget, shipped: input.shippedForget }));
  return { check, problems: reader.problems };
}

/** The checks the built-in data and a profiles file's overrides give together. */
function readAgentChecks(input: { readonly builtIn: unknown; readonly profiles: unknown }): AgentChecks {
  const raws = builtInRaws(input.builtIn);
  const accepted = acceptedProfiles(input.profiles, profileNamesOf(raws));
  for (const [harness, patch] of overridesIn(accepted.profiles)) {
    const before = raws.get(harness);
    raws.delete(harness);
    if (patch !== null) {
      raws.set(harness, mergeFields(before ?? {}, patch));
    }
  }
  const checks: Record<string, AgentCheck> = {};
  const problems: string[] = [...accepted.problems];
  for (const [harness, raw] of raws) {
    const read = readAgentCheck(harness, { raw, shippedForget: shippedForgetOf(input.builtIn, harness) });
    problems.push(...read.problems);
    if (read.problems.length === 0) {
      checks[harness] = read.check;
    }
  }
  return { checks, problems };
}

export type { AgentChecks };
export { readAgentChecks, SCENARIO_NAMES };
