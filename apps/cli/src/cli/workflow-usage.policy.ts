/** The workflow client owns argument parsing; its public commands as listed by seatd help. */
export const WORKFLOW_USAGE_LINE = [
  "workflow <action> [arguments]",
  "build, test and run workflows; run seatd workflow --help",
] as const;

export const WORKFLOW_ACTIONS = [
  ["build FILE [-o PLAN]", "compile a trusted workflow into a portable plan"],
  ["check PLAN", "verify a plan without running project code"],
  ["test PLAN [CASE]", "simulate a recorded case without a daemon"],
  ["replay PLAN CASE [NEW_PLAN]", "replay recorded decisions and compare an edited plan"],
  ["run PLAN [--id ID]", "start a run with an optional run id"],
  ["show ID", "inspect a run"],
  ["list", "list runs"],
  ["resolve ID CASE ANSWER_JSON", "answer an open intervention with one JSON argument"],
  ["cancel ID", "cancel a run"],
  ["migrate ID PLAN --from DIGEST", "move a quiescent run to a new plan"],
] as const;

export const WORKFLOW_NOTES = [
  "Build, check, test and replay are local. Run and the other live commands use seatd-workflows at <root>/workflows.sock.",
  "Build writes the plan to stdout unless -o names a file. Test without CASE runs every embedded case.",
  "Live commands discover the daemon root; override with --root DIR. Only the host may run, cancel or migrate a plan.",
  "Start seatd workflows --programs for a fresh program store. Use --role ROLE only for delegated work.",
  "Only use code you trust. Pass --remote before workflow to use another host.",
  "Results are JSON on stdout (exit 0). Errors go to stderr (exit 1).",
] as const;
