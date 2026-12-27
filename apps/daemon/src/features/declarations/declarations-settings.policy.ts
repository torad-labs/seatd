import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type Setting, settingNamed } from "#kernel/setting.ts";

/**
 * The variable the declarations block reads: whether the seats a graceful drain stopped resume in their own
 * sessions once the daemon can start them again (docs/cli-reference.md section 2.5). New with that resume,
 * so it has no old name. Read at start, so a change takes a restart. It is off unless the host turns it on: a
 * resume continues a seat's conversation with nobody asked, and the daemon can't read what that costs.
 */
export const DECLARATIONS_SETTINGS: { readonly resumeAfterDrain: Setting<"on" | "off"> } = Object.freeze({
  resumeAfterDrain: settingNamed<"on" | "off">(SEATD_VARIABLE.resumeAfterDrain, "off"),
});
