import type { VERB_TABLE } from "./verbs.ts";

/** What a verb's parser is handed: the frame's `args`, which may be absent. */
export type Args = Parameters<(typeof VERB_TABLE)["write"]["parseArguments"]>[0];

/** Every argument failure is answered with MALFORMED, carrying the legacy's own reason. */
export function refusal(reason: string): unknown {
  return { ok: false, error: { code: "MALFORMED", reason } };
}

export function accepts(value: unknown): unknown {
  return { ok: true, value };
}
