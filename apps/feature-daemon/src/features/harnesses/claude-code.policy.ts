import { builtInProfileOf } from "./configured-profile.policy.ts";
import type { HarnessProfile } from "./harness.types.ts";

/** Program facts come from the shipped JSON. */
export const CLAUDE_CODE_PROFILE: HarnessProfile = builtInProfileOf("claude");
