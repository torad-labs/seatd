import { readTextList } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import type { RecordedStartForm } from "./harness.types.ts";
import { SESSION_PLACEHOLDER } from "./session-flags.policy.ts";

/** Every start form a profile may name. */
const START_FORMS: readonly RecordedStartForm[] = ["start", "utc-ctime-seconds"];
/** A flag: a dash and a name, with no `=` or space, so it can be matched exactly. */
const FLAG_SHAPE = /^-[^\s=]+$/u;
/** The words a refusal of a template needs to say whether it must hold `{session}`: "" or "not ". */
function holdPrefix(isSessionNamed: boolean): "" | "not " {
  if (isSessionNamed) {
    return "";
  }
  return "not ";
}

/** An error's message, or `fallback` for a thrown value that is no error. */
export function messageOf(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    return error.message;
  }
  return fallback;
}

/** A list of flags, each a dash and a name, with no `=` or space, so it can be matched exactly. */
export function readFlagList(raw: unknown, at: string): Result<readonly string[], string> {
  const flags = readTextList(raw, at);
  if (!flags.ok) {
    return flags;
  }
  const bad = flags.value.find((flag) => !FLAG_SHAPE.test(flag));
  if (bad === undefined) {
    return flags;
  }
  return err(`${at} holds '${bad}', which is not a flag`);
}

/** An argv template that must, or must not, hold `{session}`. */
export function readTemplate(
  raw: unknown,
  options: { readonly at: string; readonly isSessionNamed: boolean },
): Result<readonly string[], string> {
  const template = readTextList(raw, options.at);
  if (!template.ok) {
    return template;
  }
  const isNamed = template.value.some((arg) => arg.includes(SESSION_PLACEHOLDER));
  if (template.value.length === 0) {
    return err(`${options.at} must not be empty`);
  }
  if (isNamed !== options.isSessionNamed) {
    return err(`${options.at} must ${holdPrefix(options.isSessionNamed)}hold ${SESSION_PLACEHOLDER}`);
  }
  return template;
}

/**
 * The forms a program records a process's start in, as profile data names them: a non-empty list of the forms seatd
 * can compare (`start`, `utc-ctime-seconds`), so a profile edit, never a release, follows a program that changes how
 * it writes one.
 */
export function readStartForms(raw: unknown, at: string): Result<readonly RecordedStartForm[], string> {
  const known = START_FORMS.join(", ");
  if (!Array.isArray(raw) || raw.length === 0) {
    return err(`${at} must be a non-empty list of start forms: ${known}`);
  }
  const forms: RecordedStartForm[] = [];
  for (const [index, entry] of raw.entries()) {
    const form = START_FORMS.find((candidate) => candidate === entry);
    if (form === undefined) {
      return err(`${at}[${index}] must be one of ${known}`);
    }
    forms.push(form);
  }
  return ok(forms);
}
