/*
 * The help words of `seatd managed`, which sends one managed-session request read from standard input
 * (docs/managed-pipes.md). The help tables take them from here by one line each.
 */

export const MANAGED_USAGE: readonly [synopsis: string, summary: string] = [
  "managed [--wait-ready | --wait-settled] < request.json",
  "send one JSON request on stdin (launch, inspect, send, action, lookup, retire; see docs/managed-pipes.md). Print one JSON line. --wait-ready waits for a launch or inspect to be ready or ended; --wait-settled waits for retirement. Both print only the final receipt, including any tookOver details.",
];

export const MANAGED_SUMMARY = "send a managed-session request";

export const MANAGED_NOTE =
  "The daemon checks launch ownership using the usual seat or host token. " +
  'To message the current holder, send {"op":"send","session":"S","id":"ID","text":"TEXT"} without wait flags. The call waits for startup and names the receiving launch. ' +
  'If a launch is refused because the session is held, retry with "takeOver": "KEY" using the reported holder key. This ends the holder and starts the new launch.';

export const MANAGED_FLAG_WORDS: Readonly<Record<string, string>> = {
  "--wait-ready":
    "launch or inspect only: wait for a ready receipt with the episode, child and generation. If the launch fails, exits or settles first, print the receipt and exit 4 (LAUNCH_ENDED). Preserve tookOver even if a later inspect fails.",
  "--wait-settled": "retire only: repeat the request until settled",
};

export const MANAGED_OPERAND: { readonly label: string; readonly description: string } = {
  label: "(stdin)",
  description: "a JSON managed-session request read from standard input",
};

export const MANAGED_EXAMPLES: readonly (readonly string[])[] = [
  ["managed"],
  ["managed", "--wait-ready"],
  ["managed", "--wait-settled"],
];

/** The examples as a page shows them, with the stdin redirect an argv cannot say. */
export const MANAGED_EXAMPLE_TEXT: Readonly<Record<number, string>> = {
  0: "seatd managed < request.json",
  1: "seatd managed --wait-ready < launch.json",
  2: "seatd managed --wait-settled < retire.json",
};
