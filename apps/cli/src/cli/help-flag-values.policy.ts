import { DONE_FLAG_VALUES } from "./done-help.policy.ts";

/*
 * The placeholder a value flag's value takes in the synopses and help pages. A command whose own reading of a flag
 * differs overrides it in help-flags.policy.ts, beside the words that say what each flag means.
 */

/** Each value flag's placeholder, as the synopses write it. */
export const FLAG_VALUE_NAMES: Readonly<Record<string, string>> = {
  "--parent": "<id>",
  "--depends-on": "<ids>",
  "--budget-tokens": "<count>",
  "--repo": "<path>",
  "--provider": "<program>",
  "--work-dir": "<dir>",
  "--model": "<model>",
  "--effort": "<effort>",
  "--group": "<group>",
  "--events": "<kinds>",
  "--requester": "<principal>",
  "--work": "<label>",
  "--kind": "<kind>",
  "--tag": "<KEY=VALUE>",
  "--env": "<KEY=VALUE>",
  "--harness-session": "<id>",
  "--endpoint": "<url>",
  "--session": "<id>",
  "--episode-label": "<label>",
  "--max-bytes": "<bytes>",
  "--timeout": "<duration>",
  "--by": "<grouping>",
  "--interval": "<seconds>",
  "--delivery": "<mode>",
  "--idempotency-key": "<key>",
  "--seat": "<name>",
  "--desktop": "<local-id>",
  "--since": "<hash>",
  "--lines": "<count>",
  "--until": "<states>",
  "--memory-high": "<size>",
  "--memory-max": "<size>",
  "--cpu-quota": "<n%>",
  "--tasks-max": "<n>",
  "--cpu-weight": "<n>",
  "--io-weight": "<n>",
  "--tool-use": "<id>",
  "--tool-use-id": "<id>",
  "--answers": "<json>",
  "--annotations": "<json>",
  "--message": "<text>",
  "--draft": "<id>",
  "--to": "<version>",
  ...DONE_FLAG_VALUES,
};
