import { type Fields, optional, readFields, readText } from "@seatd/pipe-plan/profile-fields";
import type { InputBox, PasteFold, VisibleRows } from "#kernel/input-box.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { readCount } from "./configured-profile-fields.policy.ts";
import { readPattern } from "./configured-profile-sections.policy.ts";
import { INPUT_BOX_KEYS, PASTE_FOLD_KEYS, VISIBLE_ROWS_KEYS } from "./profile-keys.policy.ts";

function readInputDecorations(
  box: Fields,
): Result<
  Pick<
    InputBox,
    | "placeholder"
    | "placeholderStyle"
    | "rulePattern"
    | "scrolledRule"
    | "scrolledRow"
    | "unfocused"
    | "echoPattern"
    | "suggestion"
  >,
  string
> {
  const placeholder = optional(box.placeholder, (present) => readPattern(present, "inputBox.placeholder"));
  if (!placeholder.ok) {
    return placeholder;
  }
  const suggestion = optional(box.suggestion, (present) => readPattern(present, "inputBox.suggestion"));
  if (!suggestion.ok) {
    return suggestion;
  }
  const { placeholderStyle } = box;
  if (placeholderStyle !== undefined && placeholderStyle !== "dim" && placeholderStyle !== "pattern") {
    return err("inputBox.placeholderStyle must be 'dim' or 'pattern'");
  }
  const rulePattern = optional(box.rulePattern, (present) => readPattern(present, "inputBox.rulePattern"));
  if (!rulePattern.ok) {
    return rulePattern;
  }
  const scrolledRule = optional(box.scrolledRule, (present) => readPattern(present, "inputBox.scrolledRule"));
  if (!scrolledRule.ok) {
    return scrolledRule;
  }
  const scrolledRow = optional(box.scrolledRow, (present) => readPattern(present, "inputBox.scrolledRow"));
  if (!scrolledRow.ok) {
    return scrolledRow;
  }
  const unfocused = optional(box.unfocused, (present) => readPattern(present, "inputBox.unfocused"));
  if (!unfocused.ok) {
    return unfocused;
  }
  const echoPattern = optional(box.echoPattern, (present) => readPattern(present, "inputBox.echoPattern"));
  if (!echoPattern.ok) {
    return echoPattern;
  }
  return ok({
    placeholder: placeholder.value,
    suggestion: suggestion.value,
    placeholderStyle,
    rulePattern: rulePattern.value,
    scrolledRule: scrolledRule.value,
    scrolledRow: scrolledRow.value,
    unfocused: unfocused.value,
    echoPattern: echoPattern.value,
  });
}

/** All four numbers, or none: a half-given rule would cut by a number nobody chose. */
function readPasteFold(raw: unknown): Result<PasteFold, string> {
  const fields = readFields(raw, { at: "inputBox.pasteFold", keys: PASTE_FOLD_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const maxChars = readCount(fields.value.maxChars, { at: "inputBox.pasteFold.maxChars", least: 1 });
  if (!maxChars.ok) {
    return maxChars;
  }
  const maxNewlines = readCount(fields.value.maxNewlines, { at: "inputBox.pasteFold.maxNewlines", least: 0 });
  if (!maxNewlines.ok) {
    return maxNewlines;
  }
  const reservedRows = readCount(fields.value.reservedRows, {
    at: "inputBox.pasteFold.reservedRows",
    least: 0,
  });
  if (!reservedRows.ok) {
    return reservedRows;
  }
  const settleMs = readCount(fields.value.settleMs, { at: "inputBox.pasteFold.settleMs", least: 0 });
  if (!settleMs.ok) {
    return settleMs;
  }
  return ok({
    maxChars: maxChars.value,
    maxNewlines: maxNewlines.value,
    reservedRows: reservedRows.value,
    settleMs: settleMs.value,
  });
}

/** All three numbers, or none: `minRows` and `screenDivisor` positive, `reservedRows` not negative. */
function readVisibleRows(raw: unknown): Result<VisibleRows, string> {
  const fields = readFields(raw, { at: "inputBox.visibleRows", keys: VISIBLE_ROWS_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const minRows = readCount(fields.value.minRows, { at: "inputBox.visibleRows.minRows", least: 1 });
  if (!minRows.ok) {
    return minRows;
  }
  const screenDivisor = readCount(fields.value.screenDivisor, {
    at: "inputBox.visibleRows.screenDivisor",
    least: 1,
  });
  if (!screenDivisor.ok) {
    return screenDivisor;
  }
  const reservedRows = readCount(fields.value.reservedRows, {
    at: "inputBox.visibleRows.reservedRows",
    least: 0,
  });
  if (!reservedRows.ok) {
    return reservedRows;
  }
  return ok({ minRows: minRows.value, screenDivisor: screenDivisor.value, reservedRows: reservedRows.value });
}

/** What the program shows or takes for a mode: each one character that is not a space, none repeated. */
function readModeMarks(raw: unknown, at: string): Result<readonly string[], string> {
  if (!Array.isArray(raw)) {
    return err(`${at} must be a list of one-character strings`);
  }
  const marks: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || Array.from(entry).length !== 1 || entry.trim().length === 0) {
      return err(`${at} must be a list of one-character strings that are not a space`);
    }
    if (marks.includes(entry)) {
      return err(`${at} repeats '${entry}'`);
    }
    marks.push(entry);
  }
  return ok(marks);
}

/** Only whitespace: it is pasted into every message, whose words stay the sender's. */
function readPasteEnding(raw: unknown): Result<string, string> {
  if (typeof raw !== "string" || raw.length === 0 || raw.trim().length > 0) {
    return err("inputBox.pasteEnding must be one or more spaces");
  }
  return ok(raw);
}

/** What the program makes of a message's first and last characters, and what it shows in another mode. */
function readEntryMarks(
  box: Fields,
): Result<Pick<InputBox, "modePrefixes" | "modePrompts" | "continuationSuffix" | "pasteEnding">, string> {
  const modePrefixes = optional(box.modePrefixes, (present) =>
    readModeMarks(present, "inputBox.modePrefixes"),
  );
  if (!modePrefixes.ok) {
    return modePrefixes;
  }
  const modePrompts = optional(box.modePrompts, (present) => readModeMarks(present, "inputBox.modePrompts"));
  if (!modePrompts.ok) {
    return modePrompts;
  }
  const continuationSuffix = optional(box.continuationSuffix, (present) =>
    readText(present, "inputBox.continuationSuffix"),
  );
  if (!continuationSuffix.ok) {
    return continuationSuffix;
  }
  const pasteEnding = optional(box.pasteEnding, readPasteEnding);
  if (!pasteEnding.ok) {
    return pasteEnding;
  }
  return ok({
    modePrefixes: modePrefixes.value,
    modePrompts: modePrompts.value,
    continuationSuffix: continuationSuffix.value,
    pasteEnding: pasteEnding.value,
  });
}

export function readInputBox(raw: unknown): Result<InputBox, string> {
  const fields = readFields(raw, { at: "inputBox", keys: INPUT_BOX_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const box = fields.value;
  const rule = readText(box.rule, "inputBox.rule");
  if (!rule.ok) {
    return rule;
  }
  if (Array.from(rule.value).length !== 1 || rule.value.trim().length === 0) {
    return err("inputBox.rule must be one glyph that is not a space");
  }
  const prompt = readText(box.prompt, "inputBox.prompt");
  if (!prompt.ok) {
    return prompt;
  }
  if (prompt.value.trim() !== prompt.value) {
    return err("inputBox.prompt must not start or end with a space");
  }
  const indent = readCount(box.indent ?? 0, { at: "inputBox.indent", least: 0 });
  if (!indent.ok) {
    return indent;
  }
  const decorations = readInputDecorations(box);
  if (!decorations.ok) {
    return decorations;
  }
  const pasteFold = optional(box.pasteFold, readPasteFold);
  if (!pasteFold.ok) {
    return pasteFold;
  }
  const entry = readEntryMarks(box);
  if (!entry.ok) {
    return entry;
  }
  const visibleRows = optional(box.visibleRows, readVisibleRows);
  if (!visibleRows.ok) {
    return visibleRows;
  }
  return ok({
    ruleGlyph: rule.value,
    prompt: prompt.value,
    indent: indent.value,
    pasteFold: pasteFold.value,
    visibleRows: visibleRows.value,
    ...entry.value,
    ...decorations.value,
  });
}
