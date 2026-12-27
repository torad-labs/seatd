import { optional, readFields } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import { SCREEN_VERDICTS } from "#kernel/screen-verdict.ts";
import { readPattern } from "./configured-profile-sections.policy.ts";
import { SCREEN_RULE_KEYS, SCREEN_STATE_KEYS } from "./profile-keys.policy.ts";
import type { ScreenStateRule, ScreenStateRules } from "./screen-state.types.ts";
import { readScreenConstraints } from "./screen-state-constraints.policy.ts";

/**
 * A context accounts for a whole prefix: compiled to match from the prefix's start to its end, so the
 * engine tries every alternative and repetition that could consume all of it, not only its first match.
 */
function wholePrefix(context: RegExp | undefined): RegExp | undefined {
  if (context === undefined) {
    return undefined;
  }
  return new RegExp(`(?:${context.source})(?![\\s\\S])`, `${context.flags}y`);
}

/** Indices preserve the relationship between a captured input and its SGR evidence. */
function indexed(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, `${pattern.flags}dg`);
}

/** A pattern whose `input` capture is read where it stands, so compiled with indices. */
function readIndexedPattern(raw: unknown, at: string): Result<RegExp, string> {
  const pattern = readPattern(raw, at);
  if (!pattern.ok) {
    return pattern;
  }
  return ok(indexed(pattern.value));
}

function readRule(raw: unknown): Result<ScreenStateRule, string> {
  const fields = readFields(raw, {
    at: "screenState.rules[]",
    keys: SCREEN_RULE_KEYS,
  });
  if (!fields.ok) {
    return fields;
  }
  const { value } = fields;
  const state = SCREEN_VERDICTS.find((candidate) => candidate === value.state);
  if (state === undefined) {
    return err("screenState rule has an invalid state");
  }
  const pattern = readPattern(value.pattern, "screenState.rules[].pattern");
  if (!pattern.ok) {
    return pattern;
  }
  const rejectBefore = optional(value.rejectBefore, (present) =>
    readPattern(present, "screenState.rules[].rejectBefore"),
  );
  if (!rejectBefore.ok) {
    return rejectBefore;
  }
  const restContext = optional(value.restContext, (present) =>
    readPattern(present, "screenState.rules[].restContext"),
  );
  if (!restContext.ok) {
    return restContext;
  }
  if (value.requiresEmpty !== undefined && typeof value.requiresEmpty !== "boolean") {
    return err("screenState.rules[].requiresEmpty must be a boolean");
  }
  if (state === "prompt" && (value.requiresEmpty !== true || restContext.value === undefined)) {
    return err("prompt requires an empty composer and complete rest context");
  }
  const constraints = readScreenConstraints(value);
  if (!constraints.ok) {
    return constraints;
  }
  return ok({
    state,
    ...constraints.value,
    pattern: indexed(pattern.value),
    rejectBefore: rejectBefore.value,
    restContext: wholePrefix(restContext.value),
    isEmptyRequired: value.requiresEmpty === true,
  });
}

export function readScreenStateRules(raw: unknown): Result<ScreenStateRules, string> {
  const fields = readFields(raw, { at: "screenState", keys: SCREEN_STATE_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const placeholder = readPattern(fields.value.placeholder, "screenState.placeholder");
  if (!placeholder.ok) {
    return placeholder;
  }
  const defaultContext = optional(fields.value.defaultContext, (present) =>
    readPattern(present, "screenState.defaultContext"),
  );
  if (!defaultContext.ok) {
    return defaultContext;
  }
  const typedComposer = optional(fields.value.typedComposer, (present) =>
    readIndexedPattern(present, "screenState.typedComposer"),
  );
  if (!typedComposer.ok) {
    return typedComposer;
  }
  const echoPattern = optional(fields.value.echoPattern, (present) =>
    readPattern(present, "screenState.echoPattern"),
  );
  if (!echoPattern.ok) {
    return echoPattern;
  }
  if (!Array.isArray(fields.value.rules)) {
    return err("screenState.rules must be a list");
  }
  const rules: ScreenStateRule[] = [];
  for (const definition of fields.value.rules) {
    const rule = readRule(definition);
    if (!rule.ok) {
      return rule;
    }
    rules.push(rule.value);
  }
  return ok({
    placeholder: placeholder.value,
    defaultContext: wholePrefix(defaultContext.value),
    typedComposer: typedComposer.value,
    echoPattern: echoPattern.value,
    rules,
  });
}
