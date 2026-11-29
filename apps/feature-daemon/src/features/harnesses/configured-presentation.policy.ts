import { type Fields, optional, readFields, readNameList } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import { readInputBox } from "./configured-input-box.policy.ts";
import { readFlagList } from "./configured-profile-fields.policy.ts";
import { readDialogs } from "./configured-profile-sections.policy.ts";
import type { ChoiceFlags, HarnessProfile } from "./harness.types.ts";
import { CHOICE_FLAG_KEYS } from "./profile-keys.policy.ts";
import { readStatus } from "./profile-status.policy.ts";
import { readScreenStateRules } from "./screen-state-rules.policy.ts";

type Presentation = Pick<
  HarnessProfile,
  | "inputBox"
  | "interruptKeys"
  | "choiceFlags"
  | "heldPasteDialogs"
  | "status"
  | "screenState"
  | "executableAliases"
>;

/** Keys as typed: a control character such as Escape is the point, so only an empty string is refused. */
function readKeys(raw: unknown, at: string): Result<string, string> {
  if (typeof raw !== "string" || raw.length === 0) {
    return err(`${at} must be a non-empty string`);
  }
  return ok(raw);
}

function readChoiceFlag(raw: unknown, at: string): Result<string | undefined, string> {
  return optional(raw, (present) => {
    const flags = readFlagList([present], at);
    if (!flags.ok) {
      return flags;
    }
    return ok(flags.value[0] ?? "");
  });
}

/** The flags a program takes a declared seat's model and effort by, each a flag such as `--model`. */
function readChoiceFlags(raw: unknown): Result<ChoiceFlags, string> {
  const fields = readFields(raw, { at: "choiceFlags", keys: CHOICE_FLAG_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const model = readChoiceFlag(fields.value.model, "choiceFlags.model");
  if (!model.ok) {
    return model;
  }
  const effort = readChoiceFlag(fields.value.effort, "choiceFlags.effort");
  if (!effort.ok) {
    return effort;
  }
  return ok({ model: model.value, effort: effort.value });
}

export function readPresentation(profile: Fields): Result<Presentation, string> {
  const inputBox = optional(profile.inputBox, readInputBox);
  if (!inputBox.ok) {
    return inputBox;
  }
  const interruptKeys = optional(profile.interruptKeys, (present) => readKeys(present, "interruptKeys"));
  if (!interruptKeys.ok) {
    return interruptKeys;
  }
  const choiceFlags = optional(profile.choiceFlags, readChoiceFlags);
  if (!choiceFlags.ok) {
    return choiceFlags;
  }
  const dialogs = optional(profile.dialogs, readDialogs);
  if (!dialogs.ok) {
    return dialogs;
  }
  const status = optional(profile.status, readStatus);
  if (!status.ok) {
    return status;
  }
  const screenState = optional(profile.screenState, readScreenStateRules);
  if (!screenState.ok) {
    return screenState;
  }
  const aliases = optional(profile.executableAliases, (present) =>
    readNameList(present, "executableAliases"),
  );
  if (!aliases.ok) {
    return aliases;
  }
  return ok({
    executableAliases: aliases.value,
    inputBox: inputBox.value,
    interruptKeys: interruptKeys.value,
    choiceFlags: choiceFlags.value,
    heldPasteDialogs: dialogs.value ?? [],
    status: status.value,
    screenState: screenState.value,
  });
}
