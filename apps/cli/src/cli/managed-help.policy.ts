/*
 * The help words of `seatd managed`, which sends one managed-session request read from standard input
 * (docs/managed-pipes.md). The help tables take them from here by one line each.
 */

export const MANAGED_USAGE: readonly [synopsis: string, summary: string] = [
  "managed [--wait-ready | --wait-settled] < request.json",
  "send one managed-session request, a JSON object on stdin with its op (launch, inspect, send, action, lookup, retire and the others of docs/managed-pipes.md), and print the daemon's reply as one JSON line; with --wait-ready, a launch or inspect is asked again until the session is ready or has ended, and with --wait-settled a retire is repeated until it is settled; either prints only the last receipt, which after a launch with takeOver still says what the launch ended",
];

export const MANAGED_SUMMARY = "send a managed-session request";

export const MANAGED_NOTE =
  "managed takes one literal JSON request on stdin and nothing else: the token comes from the root, as for every command. " +
  "The daemon checks the request as it checks any client's, so a launch owned by another caller is refused here too. " +
  'A message for whoever holds a session is {"op":"send","session":S,"id":ID,"text":TEXT}: its reply names the launch it went to, a holder that is still starting is waited for inside the call, and no wait goes with it. ' +
  'A launch on a held session is refused with the key of its holder, and the same launch with "takeOver": KEY ends that holder and starts in its place.';

export const MANAGED_FLAG_WORDS: Readonly<Record<string, string>> = {
  "--wait-ready":
    "launch or inspect only, never send: ask again until the receipt is ready, with its episode, child and generation, or the launch has failed, exited or settled (exit 4, LAUNCH_ENDED, the receipt still printed); a launch with takeOver waits the same way, and the receipt printed keeps its tookOver, also beside the failure of a later asking",
  "--wait-settled": "retire only, never send: repeat the same retire until its receipt is settled",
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
