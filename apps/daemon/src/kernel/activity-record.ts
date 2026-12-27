/** Declarative lifecycle evidence from a program-owned JSONL transcript. No runtime code is loaded. */
export interface ActivityRecordRules {
  readonly timestamp: string;
  readonly rules: readonly {
    readonly state: "working" | "idle" | "waiting";
    readonly match: Readonly<Record<string, string>>;
  }[];
}

export interface ActivityRecord {
  readonly state: "working" | "idle" | "waiting";
  readonly at: number;
}

/**
 * What a seat is doing, as `status` reports it and `list` shows it: working, idle, waiting on its user, dead
 * once its process exited, or unknown when there is no evidence.
 */
export type ActivityState = "working" | "idle" | "waiting" | "dead" | "unknown";
