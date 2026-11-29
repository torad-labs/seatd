import { INBOX_ACTIONS, INBOX_NOTES, INBOX_USAGE_LINE } from "./inbox-usage.policy.ts";
import { WORKSPACE_ACTIONS, WORKSPACE_NOTES, WORKSPACE_USAGE_LINE } from "./workspace-usage.policy.ts";

/*
 * The two command families `seatd help` lists beside the commands, workspace and inbox, as one table:
 * the family's synopsis, its actions and the notes that hold for all of them. Its text page
 * (help-view.policy.ts) and its JSON entry (help-json.policy.ts) both read it, so they say the same.
 */

/** A family of actions under one command word, which its own parser reads. */
type HelpFamilyName = "workspace" | "inbox";

/** A synopsis, its name first, and what it does. */
type UsageEntry = readonly [synopsis: string, summary: string];

/** What a family's help says: its synopsis, each action's, and the notes after them. */
interface HelpFamily {
  readonly usage: UsageEntry;
  readonly actions: readonly UsageEntry[];
  readonly notes: readonly string[];
}

const HELP_FAMILIES: Readonly<Record<HelpFamilyName, HelpFamily>> = {
  workspace: { usage: WORKSPACE_USAGE_LINE, actions: WORKSPACE_ACTIONS, notes: WORKSPACE_NOTES },
  inbox: { usage: INBOX_USAGE_LINE, actions: INBOX_ACTIONS, notes: INBOX_NOTES },
};

/** The family's help as the table holds it. */
function helpFamilyOf(family: HelpFamilyName): HelpFamily {
  return HELP_FAMILIES[family];
}

export type { HelpFamilyName };
export { helpFamilyOf };
