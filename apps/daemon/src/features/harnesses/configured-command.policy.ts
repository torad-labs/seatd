import { isFields, readFields, readText } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import type { OptionGrammar } from "./codex-grammar.policy.ts";
import type { CommandGrammar } from "./codex-session.policy.ts";
import type { WorkingDirectoryRules } from "./command-directory.policy.ts";
import { readFlagList } from "./configured-profile-fields.policy.ts";
import { DIRECTORY_KEYS, GRAMMAR_KEYS, OPTION_KEYS, SIMPLE_DIRECTORY_KEYS } from "./profile-keys.policy.ts";

function readImageCount(raw: unknown): "one" | "every" {
  if (raw === "every") {
    return "every";
  }
  return "one";
}

function readStringList(raw: unknown, at: string): Result<readonly string[], string> {
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== "string")) {
    return err(`${at} must be a list of strings`);
  }
  return ok(raw);
}

function readOptions(raw: unknown): Result<OptionGrammar, string> {
  const fields = readFields(raw, { at: "option grammar", keys: OPTION_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const options = fields.value;
  const values = readFlagList(options.values ?? [], "option grammar.values");
  if (!values.ok) {
    return values;
  }
  const switches = readFlagList(options.switches ?? [], "option grammar.switches");
  if (!switches.ok) {
    return switches;
  }
  const exits = readFlagList(options.exits ?? [], "option grammar.exits");
  if (!exits.ok) {
    return exits;
  }
  const imageFlags = readFlagList(options.imageFlags ?? [], "option grammar.imageFlags");
  if (!imageFlags.ok) {
    return imageFlags;
  }
  if (options.images !== undefined && options.images !== "one" && options.images !== "every") {
    return err("option grammar.images must be 'one' or 'every'");
  }
  return ok({
    values: values.value,
    switches: switches.value,
    exits: exits.value,
    imageFlags: imageFlags.value,
    images: readImageCount(options.images),
  });
}

function readLevels(raw: unknown): Result<CommandGrammar["levels"], string> {
  if (!isFields(raw)) {
    return err("sessions.grammar.levels must be an object");
  }
  const root = readOptions(raw.root);
  if (!root.ok) {
    return root;
  }
  const exec = readOptions(raw.exec);
  if (!exec.ok) {
    return exec;
  }
  const resume = readOptions(raw.resume);
  if (!resume.ok) {
    return resume;
  }
  const execResume = readOptions(raw["exec resume"]);
  if (!execResume.ok) {
    return execResume;
  }
  return ok({ root: root.value, exec: exec.value, resume: resume.value, "exec resume": execResume.value });
}

function readCommandGrammar(raw: unknown): Result<CommandGrammar, string> {
  const fields = readFields(raw, { at: "sessions.grammar", keys: GRAMMAR_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const grammar = fields.value;
  const levels = readLevels(grammar.levels);
  if (!levels.ok) {
    return levels;
  }
  const lists: Record<string, readonly string[]> = {};
  for (const key of ["execSubcommands", "sessionSubcommands", "otherRoot", "otherExec", "lastFlags"]) {
    const list = readStringList(grammar[key] ?? [], `sessions.grammar.${key}`);
    if (!list.ok) {
      return list;
    }
    lists[key] = list.value;
  }
  const resumeSubcommand = readText(grammar.resumeSubcommand, "sessions.grammar.resumeSubcommand");
  if (!resumeSubcommand.ok) {
    return resumeSubcommand;
  }
  if (grammar.sessionIdFormat !== "uuid" && grammar.sessionIdFormat !== "text") {
    return err("sessions.grammar.sessionIdFormat must be 'uuid' or 'text'");
  }
  return ok({
    levels: levels.value,
    execSubcommands: lists.execSubcommands ?? [],
    sessionSubcommands: lists.sessionSubcommands ?? [],
    otherRoot: lists.otherRoot ?? [],
    otherExec: lists.otherExec ?? [],
    lastFlags: lists.lastFlags ?? [],
    resumeSubcommand: resumeSubcommand.value,
    sessionIdFormat: grammar.sessionIdFormat,
  });
}

function readSimpleWorkingDirectory(raw: unknown): Result<WorkingDirectoryRules, string> {
  const fields = readFields(raw, { at: "workingDirectory", keys: SIMPLE_DIRECTORY_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const flags = readFlagList(fields.value.flags, "workingDirectory.flags");
  if (!flags.ok) {
    return flags;
  }
  if (flags.value.length === 0) {
    return err("workingDirectory.flags must not be empty");
  }
  return ok({ flags: flags.value });
}

function readWorkingDirectory(raw: unknown): Result<WorkingDirectoryRules, string> {
  if (isFields(raw) && raw.flags !== undefined && raw.shortFlag === undefined) {
    return readSimpleWorkingDirectory(raw);
  }
  const fields = readFields(raw, { at: "workingDirectory", keys: DIRECTORY_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const rules = fields.value;
  const shortFlag = readText(rules.shortFlag, "workingDirectory.shortFlag");
  if (!shortFlag.ok) {
    return shortFlag;
  }
  const longFlag = readText(rules.longFlag, "workingDirectory.longFlag");
  if (!longFlag.ok) {
    return longFlag;
  }
  const worktreeFlag = readText(rules.worktreeFlag, "workingDirectory.worktreeFlag");
  if (!worktreeFlag.ok) {
    return worktreeFlag;
  }
  const execSubcommands = readStringList(rules.execSubcommands, "workingDirectory.execSubcommands");
  if (!execSubcommands.ok) {
    return execSubcommands;
  }
  const sessionSubcommands = readStringList(rules.sessionSubcommands, "workingDirectory.sessionSubcommands");
  if (!sessionSubcommands.ok) {
    return sessionSubcommands;
  }
  const rootOptions = readOptions(rules.rootOptions);
  if (!rootOptions.ok) {
    return rootOptions;
  }
  return ok({
    shortFlag: shortFlag.value,
    longFlag: longFlag.value,
    worktreeFlag: worktreeFlag.value,
    execSubcommands: execSubcommands.value,
    sessionSubcommands: sessionSubcommands.value,
    rootOptions: rootOptions.value,
  });
}

export { readCommandGrammar, readWorkingDirectory };
