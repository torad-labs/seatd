/*
 * The help words of `seatd done` and `seatd result`, a seat's own Done and the reading of a run's end, and of the
 * flag `send-message` takes for them. The help tables take them from here by one line each.
 */

export const DONE_USAGE: Readonly<Record<"done" | "result", readonly [synopsis: string, summary: string]>> = {
  done: [
    "done (<text>... | - | --result-file <path>) [--work-id <id>]",
    "run inside a seat: record its final result and end its own run, freeing its slot; refused with no seat token (exit 4), while messages to it are undelivered, or for work other than its current work; the declaration stays, so start and resume still work",
  ],
  result: [
    "result <seat> [--episode <seat_id>]",
    "how one run of a seat ended: running, done with its result, exited with its recorded end, or unknown; by its current or latest run, or the run --episode names even after the name was reused",
  ],
};

export const DONE_SUMMARIES: Readonly<Record<"done" | "result", string>> = {
  done: "end your own seat's run",
  result: "read a run's final result",
};

export const DONE_EXAMPLES: Readonly<Record<"done" | "result", readonly (readonly string[])[]>> = {
  done: [
    ["done", "all tests pass; the fix is on branch fix-login"],
    ["done", "--result-file", "report.md", "--work-id", "task-42"],
    ["done", "-", "--json"],
  ],
  result: [
    ["result", "agent"],
    ["result", "agent", "--episode", "seat_12"],
    ["result", "agent", "--json"],
  ],
};

export const DONE_FLAG_WORDS: Readonly<Record<string, string>> = {
  "--result-file": "read the final result from this file instead of the words or standard input",
  "--work-id":
    "the work this is about: send-message makes it the running seat's current work, and done must name the same one",
  "--episode": "read this run, as seat_<episode>, rather than the seat's current or latest run",
};

export const DONE_FLAG_VALUES: Readonly<Record<string, string>> = {
  "--result-file": "<path>",
  "--work-id": "<id>",
  "--episode": "<seat_id>",
};
