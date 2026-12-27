import type { InputComposer, InputKind } from "#kernel/input-box.ts";
import type { HarnessProfile } from "./harness.types.ts";

/**
 * The composer a harness marks in its screen-state rules (30-screen-state.md): the rules' patterns,
 * whose named `input` capture is the composer, and the placeholder an empty one shows dim. Submit
 * reads it where the harness draws no input box. Undefined when the profile has no screen-state rules.
 */
export function inputComposerOf(profile: HarnessProfile | undefined): InputComposer | undefined {
  const rules = profile?.screenState;
  if (rules === undefined) {
    return undefined;
  }
  return {
    patterns: rules.rules.map((rule) => rule.pattern),
    typedComposer: rules.typedComposer,
    placeholder: rules.placeholder,
  };
}

/** What submit reads as the input of a seat running `profile`: its box first, else its composer, else its whole screen. */
export function inputKindOf(profile: HarnessProfile | undefined): InputKind {
  if (profile?.inputBox !== undefined) {
    return "box";
  }
  if (profile?.screenState !== undefined) {
    return "composer";
  }
  return "screen";
}
