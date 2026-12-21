import type { HelpTopic } from "./usage.policy.ts";

/* Examples whose printed form carries a stdin redirect an argv cannot say, by example index. */

const EXAMPLE_TEXT: Partial<Record<HelpTopic, Readonly<Record<number, string>>>> = {
  spawn: {
    0: "seatd spawn < request.json",
    1: "seatd spawn --root /tmp/seatd-root < request.json",
    2: "seatd spawn --json < request.json",
  },
  respawn: {
    0: "seatd respawn < request.json",
    1: "seatd respawn --root /tmp/seatd-root < request.json",
    2: "seatd respawn --json < request.json",
  },
  legacy: {
    0: "seatd legacy < request.json",
    1: "seatd legacy --root /tmp/seatd-root < request.json",
    2: "seatd legacy --json < request.json",
  },
  signalChannel: { 1: "seatd signal-channel < request.json" },
  screenState: { 1: "seatd screen-state --provider claude < frame.txt" },
};

/** Each topic has three examples, tested as argv against the same parser used at the terminal. */

export { EXAMPLE_TEXT };
