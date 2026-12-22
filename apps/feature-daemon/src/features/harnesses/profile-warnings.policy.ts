import { PIPE_HARNESS_KEYS, PIPE_HARNESS_MAP_KEYS, PIPE_MODEL_SWITCH_KEYS } from "@seatd/pipe-plan/profile";
import { isFields } from "@seatd/pipe-plan/profile-fields";
import {
  ACTIVITY_RECORD_KEYS,
  ACTIVITY_RULE_KEYS,
  CHOICE_FLAG_KEYS,
  DAY_FOLDERS_KEYS,
  DIRECTORY_KEYS,
  EXECUTABLE_KEYS,
  GRAMMAR_KEYS,
  GRAMMAR_LEVELS,
  INPUT_BOX_KEYS,
  MESSAGE_PACING_KEYS,
  MODEL_RECORD_KEYS,
  OPTION_KEYS,
  PASTE_FOLD_KEYS,
  PATTERN_KEYS,
  PIPE_INBOX_KEYS,
  PIPE_RECORD_RULE_KEYS,
  PIPE_RECORDS_KEYS,
  PROCESS_RECORDS_KEYS,
  PROFILE_KEYS,
  SCREEN_NUMBER_KEYS,
  SCREEN_RULE_KEYS,
  SCREEN_SELECTION_KEYS,
  SCREEN_STATE_KEYS,
  SESSION_FILES_KEYS,
  SESSION_KEYS,
  SESSION_REGISTRY_KEYS,
  SIMPLE_DIRECTORY_KEYS,
  SINCE_RULE_KEYS,
  STATUS_KEYS,
  TERMINAL_TURN_KEYS,
  TOOL_RECORD_KEYS,
  TRANSCRIPT_STATUS_KEYS,
  VISIBLE_ROWS_KEYS,
} from "./profile-keys.policy.ts";
import { NAMING_KEYS } from "./session-naming.policy.ts";

function visit(
  value: unknown,
  warnings: string[],
  schema: { readonly at: string; readonly keys: readonly string[] },
): void {
  if (!isFields(value)) {
    return;
  }
  for (const key of Object.keys(value)) {
    if (!schema.keys.includes(key)) {
      warnings.push(`${schema.at} has an unknown key '${key}'; ignored`);
    }
  }
}

function visitPatterns(patterns: unknown, warnings: string[], at: string): void {
  if (!Array.isArray(patterns)) {
    return;
  }
  for (const [index, pattern] of patterns.entries()) {
    visit(pattern, warnings, { at: `${at}[${index}]`, keys: PATTERN_KEYS });
  }
}

function visitGrammar(sessions: unknown, warnings: string[]): void {
  if (!(isFields(sessions) && isFields(sessions.grammar))) {
    return;
  }
  const { grammar } = sessions;
  visit(grammar, warnings, { at: "sessions.grammar", keys: GRAMMAR_KEYS });
  visit(grammar.levels, warnings, {
    at: "sessions.grammar.levels",
    keys: GRAMMAR_LEVELS,
  });
  if (isFields(grammar.levels)) {
    for (const [level, options] of Object.entries(grammar.levels)) {
      visit(options, warnings, { at: `sessions.grammar.levels.${level}`, keys: OPTION_KEYS });
    }
  }
}

function visitSections(raw: Readonly<Record<string, unknown>>, warnings: string[]): void {
  visit(raw.messagePacing, warnings, {
    at: "messagePacing",
    keys: MESSAGE_PACING_KEYS,
  });
  visit(raw.sessions, warnings, { at: "sessions", keys: SESSION_KEYS });
  if (isFields(raw.sessions)) {
    visit(raw.sessions.name, warnings, { at: "sessions.name", keys: NAMING_KEYS });
  }
  visit(raw.inputBox, warnings, { at: "inputBox", keys: INPUT_BOX_KEYS });
  if (isFields(raw.inputBox)) {
    visit(raw.inputBox.placeholder, warnings, { at: "inputBox.placeholder", keys: PATTERN_KEYS });
    visit(raw.inputBox.suggestion, warnings, { at: "inputBox.suggestion", keys: PATTERN_KEYS });
    visit(raw.inputBox.rulePattern, warnings, { at: "inputBox.rulePattern", keys: PATTERN_KEYS });
    visit(raw.inputBox.scrolledRule, warnings, { at: "inputBox.scrolledRule", keys: PATTERN_KEYS });
    visit(raw.inputBox.echoPattern, warnings, { at: "inputBox.echoPattern", keys: PATTERN_KEYS });
    visit(raw.inputBox.pasteFold, warnings, { at: "inputBox.pasteFold", keys: PASTE_FOLD_KEYS });
    visit(raw.inputBox.visibleRows, warnings, { at: "inputBox.visibleRows", keys: VISIBLE_ROWS_KEYS });
  }
  if (isFields(raw.transcripts)) {
    let keys = DAY_FOLDERS_KEYS;
    if (raw.transcripts.format === "processRecords") {
      keys = PROCESS_RECORDS_KEYS;
    } else if (raw.transcripts.format === "sessionFiles") {
      keys = SESSION_FILES_KEYS;
    }
    visit(raw.transcripts, warnings, { at: "transcripts", keys });
  }
  visit(raw.choiceFlags, warnings, { at: "choiceFlags", keys: CHOICE_FLAG_KEYS });
  visit(raw.sessionRegistry, warnings, { at: "sessionRegistry", keys: SESSION_REGISTRY_KEYS });
  if (
    isFields(raw.workingDirectory) &&
    raw.workingDirectory.flags !== undefined &&
    raw.workingDirectory.shortFlag === undefined
  ) {
    visit(raw.workingDirectory, warnings, { at: "workingDirectory", keys: SIMPLE_DIRECTORY_KEYS });
  } else {
    visit(raw.workingDirectory, warnings, { at: "workingDirectory", keys: DIRECTORY_KEYS });
  }
  if (isFields(raw.workingDirectory)) {
    visit(raw.workingDirectory.rootOptions, warnings, {
      at: "workingDirectory.rootOptions",
      keys: OPTION_KEYS,
    });
  }
  visitGrammar(raw.sessions, warnings);
}

function visitPipeInbox(raw: unknown, warnings: string[]): void {
  visit(raw, warnings, { at: "pipeInbox", keys: PIPE_INBOX_KEYS });
  if (!(isFields(raw) && isFields(raw.records))) {
    return;
  }
  const { records } = raw;
  visit(records, warnings, { at: "pipeInbox.records", keys: PIPE_RECORDS_KEYS });
  for (const kind of PIPE_RECORDS_KEYS) {
    const rules = records[kind];
    if (Array.isArray(rules)) {
      for (const rule of rules) {
        visit(rule, warnings, { at: `pipeInbox.records.${kind}[]`, keys: PIPE_RECORD_RULE_KEYS });
      }
    }
  }
}

function visitActivityRecords(
  section: unknown,
  warnings: string[],
  options: { readonly at: string; readonly keys: readonly string[] },
): void {
  const { at } = options;
  visit(section, warnings, options);
  if (isFields(section) && Array.isArray(section.rules)) {
    for (const rule of section.rules) {
      visit(rule, warnings, { at: `${at}.rules[]`, keys: ACTIVITY_RULE_KEYS });
    }
  }
}

function visitScreenConstraints(raw: Readonly<Record<string, unknown>>, warnings: string[]): void {
  visit(raw.selection, warnings, {
    at: "screenState.selection",
    keys: SCREEN_SELECTION_KEYS,
  });
  if (isFields(raw.selection)) {
    visit(raw.selection.pattern, warnings, { at: "screenState.selection.pattern", keys: PATTERN_KEYS });
  }
  if (Array.isArray(raw.numbers)) {
    for (const range of raw.numbers) {
      visit(range, warnings, { at: "screenState.numbers[]", keys: SCREEN_NUMBER_KEYS });
    }
  }
}

function visitScreenState(raw: Readonly<Record<string, unknown>>, warnings: string[]): void {
  visit(raw.screenState, warnings, { at: "screenState", keys: SCREEN_STATE_KEYS });
  if (isFields(raw.screenState)) {
    visit(raw.screenState.placeholder, warnings, { at: "screenState.placeholder", keys: PATTERN_KEYS });
    visit(raw.screenState.defaultContext, warnings, {
      at: "screenState.defaultContext",
      keys: PATTERN_KEYS,
    });
    visit(raw.screenState.typedComposer, warnings, {
      at: "screenState.typedComposer",
      keys: PATTERN_KEYS,
    });
    visit(raw.screenState.echoPattern, warnings, { at: "screenState.echoPattern", keys: PATTERN_KEYS });
    if (Array.isArray(raw.screenState.rules)) {
      for (const rule of raw.screenState.rules) {
        visit(rule, warnings, {
          at: "screenState.rules[]",
          keys: SCREEN_RULE_KEYS,
        });
        if (isFields(rule)) {
          visitScreenConstraints(rule, warnings);
          visit(rule.pattern, warnings, { at: "screenState.rules[].pattern", keys: PATTERN_KEYS });
          visit(rule.rejectBefore, warnings, { at: "screenState.rules[].rejectBefore", keys: PATTERN_KEYS });
          visit(rule.restContext, warnings, { at: "screenState.rules[].restContext", keys: PATTERN_KEYS });
        }
      }
    }
  }
}

function visitPipeHarnessMap(raw: unknown, warnings: string[]): void {
  visit(raw, warnings, { at: "pipeHarnessMap", keys: PIPE_HARNESS_MAP_KEYS });
  if (!isFields(raw)) {
    return;
  }
  for (const section of ["harnesses", "inactiveHarnesses"] as const) {
    const entries = raw[section];
    if (isFields(entries)) {
      for (const [id, harness] of Object.entries(entries)) {
        visit(harness, warnings, { at: `pipeHarnessMap.${section}.${id}`, keys: PIPE_HARNESS_KEYS });
      }
    }
  }
}

function visitRules(
  raw: unknown,
  warnings: string[],
  options: { readonly at: string; readonly keys: readonly string[] },
): void {
  if (Array.isArray(raw)) {
    for (const rule of raw) {
      visit(rule, warnings, { at: `${options.at}[]`, keys: options.keys });
    }
  }
}

function visitModelRecords(raw: unknown, warnings: string[]): void {
  const at = "status.transcript.model";
  visit(raw, warnings, { at, keys: MODEL_RECORD_KEYS });
  if (!isFields(raw)) {
    return;
  }
  visitRules(raw.since, warnings, { at: `${at}.since`, keys: SINCE_RULE_KEYS });
  visit(raw.tools, warnings, { at: `${at}.tools`, keys: TOOL_RECORD_KEYS });
  if (isFields(raw.tools)) {
    for (const kind of TOOL_RECORD_KEYS) {
      visitRules(raw.tools[kind], warnings, { at: `${at}.tools.${kind}`, keys: PIPE_RECORD_RULE_KEYS });
    }
  }
}

function visitStatus(raw: unknown, warnings: string[]): void {
  visit(raw, warnings, { at: "status", keys: STATUS_KEYS });
  if (!isFields(raw)) {
    return;
  }
  visitActivityRecords(raw.transcript, warnings, { at: "status.transcript", keys: TRANSCRIPT_STATUS_KEYS });
  visitActivityRecords(raw.record, warnings, { at: "status.record", keys: ACTIVITY_RECORD_KEYS });
  if (isFields(raw.transcript)) {
    visitModelRecords(raw.transcript.model, warnings);
  }
  for (const key of ["working", "waiting", "idle"]) {
    visitPatterns(raw[key], warnings, `status.${key}`);
  }
}

/** Unknown data is diagnosed while known malformed values are left to the validators. */
export function profileWarnings(raw: unknown): readonly string[] {
  const warnings: string[] = [];
  if (!isFields(raw)) {
    return warnings;
  }
  visit(raw, warnings, { at: "the profile", keys: PROFILE_KEYS });
  if (isFields(raw.executable)) {
    visit(raw.executable, warnings, { at: "executable", keys: EXECUTABLE_KEYS });
  }
  visitSections(raw, warnings);
  if (Array.isArray(raw.dialogs)) {
    for (const [index, dialog] of raw.dialogs.entries()) {
      visitPatterns(dialog, warnings, `dialogs[${index}]`);
    }
  }
  visitScreenState(raw, warnings);
  visit(raw.terminalTurn, warnings, { at: "terminalTurn", keys: TERMINAL_TURN_KEYS });
  visitPipeInbox(raw.pipeInbox, warnings);
  visit(raw.pipeModelSwitch, warnings, { at: "pipeModelSwitch", keys: PIPE_MODEL_SWITCH_KEYS });
  if (Array.isArray(raw.pipeModelSwitches)) {
    for (const [index, entry] of raw.pipeModelSwitches.entries()) {
      visit(entry, warnings, { at: `pipeModelSwitches[${index}]`, keys: PIPE_MODEL_SWITCH_KEYS });
    }
  }
  visitPipeHarnessMap(raw.pipeHarnessMap, warnings);
  visitStatus(raw.status, warnings);
  return warnings;
}
