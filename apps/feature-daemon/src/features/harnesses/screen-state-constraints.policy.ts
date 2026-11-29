import { type Fields, optional, readFields, readText } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import { readPattern } from "./configured-profile-sections.policy.ts";
import { SCREEN_NUMBER_KEYS, SCREEN_SELECTION_KEYS } from "./profile-keys.policy.ts";
import type { ScreenNumberRange, ScreenSelection, ScreenStateRule } from "./screen-state.types.ts";

function readMinimum(raw: unknown): Result<number, string> {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    return err("screenState numeric limits must be non-negative safe integers");
  }
  return ok(raw);
}

function readSelection(raw: unknown): Result<ScreenSelection, string> {
  const fields = readFields(raw, {
    at: "screenState.selection",
    keys: SCREEN_SELECTION_KEYS,
  });
  if (!fields.ok) {
    return fields;
  }
  const { value } = fields;
  const pattern = readPattern(value.pattern, "screenState.selection.pattern");
  if (!pattern.ok) {
    return pattern;
  }
  const selected = readText(value.selectedCapture, "screenState.selection.selectedCapture");
  if (!selected.ok) {
    return selected;
  }
  const ordinal = readText(value.ordinalCapture, "screenState.selection.ordinalCapture");
  if (!ordinal.ok) {
    return ordinal;
  }
  const first = readMinimum(value.first);
  if (!first.ok) {
    return first;
  }
  return ok({
    pattern: new RegExp(pattern.value.source, `${pattern.value.flags}g`),
    selectedCapture: selected.value,
    ordinalCapture: ordinal.value,
    first: first.value,
  });
}

function readRange(raw: unknown): Result<ScreenNumberRange, string> {
  const fields = readFields(raw, { at: "screenState.numbers[]", keys: SCREEN_NUMBER_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const capture = readText(fields.value.capture, "screenState.numbers[].capture");
  if (!capture.ok) {
    return capture;
  }
  const min = readMinimum(fields.value.min);
  if (!min.ok) {
    return min;
  }
  const max = optional(fields.value.maxCapture, (present) =>
    readText(present, "screenState.numbers[].maxCapture"),
  );
  if (!max.ok) {
    return max;
  }
  return ok({ capture: capture.value, min: min.value, maxCapture: max.value });
}

function readRanges(raw: unknown): Result<readonly ScreenNumberRange[], string> {
  if (!Array.isArray(raw)) {
    return err("screenState.numbers must be a list");
  }
  const ranges: ScreenNumberRange[] = [];
  for (const definition of raw) {
    const range = readRange(definition);
    if (!range.ok) {
      return range;
    }
    ranges.push(range.value);
  }
  return ok(ranges);
}

const DECIMAL = /^(?:0|[1-9]\d*)$/u;

function numberOf(raw: string | undefined): number | undefined {
  if (raw === undefined || !DECIMAL.test(raw)) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    return undefined;
  }
  return value;
}

function selectionAllows(text: string, selection: ScreenSelection | undefined): boolean {
  if (selection === undefined) {
    return true;
  }
  let selected = 0;
  let ordinal = selection.first;
  for (const choice of text.matchAll(selection.pattern)) {
    if (numberOf(choice.groups?.[selection.ordinalCapture]) !== ordinal) {
      return false;
    }
    ordinal += 1;
    if (choice.groups?.[selection.selectedCapture] !== undefined) {
      selected += 1;
    }
  }
  return selected === 1;
}

function rangeAllows(match: RegExpExecArray, range: ScreenNumberRange): boolean {
  const value = numberOf(match.groups?.[range.capture]);
  if (value === undefined || value < range.min) {
    return false;
  }
  if (range.maxCapture !== undefined) {
    const maximum = numberOf(match.groups?.[range.maxCapture]);
    if (maximum === undefined || value > maximum) {
      return false;
    }
  }
  return true;
}

export function readScreenConstraints(
  raw: Fields,
): Result<Pick<ScreenStateRule, "selection" | "numbers">, string> {
  const selection = optional(raw.selection, readSelection);
  if (!selection.ok) {
    return selection;
  }
  const ranges = optional(raw.numbers, readRanges);
  if (!ranges.ok) {
    return ranges;
  }
  return ok({ selection: selection.value, numbers: ranges.value ?? [] });
}

/** Generic consistency, with all UI row patterns and capture roles supplied by profile data. */
export function constraintsAllow(match: RegExpExecArray, rule: ScreenStateRule): boolean {
  return (
    selectionAllows(match[0], rule.selection) && rule.numbers.every((range) => rangeAllows(match, range))
  );
}
