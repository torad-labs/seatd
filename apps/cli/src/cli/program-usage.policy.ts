/** The workflow client owns argument parsing; its public commands as listed by seatd help. */
export const WORKFLOW_USAGE_LINE = [
  "workflow <action> [arguments]",
  "compatibility commands for programs; see seatd help run",
] as const;

export const WORKFLOW_ACTIONS = [
  ["build FILE [-o PLAN] [--map FILE]", "compile a trusted program into a portable plan"],
  ["check PROGRAM [--objective FILE]", "verify a plan against its launch objective"],
  ["test PROGRAM FIXTURE [--objective FILE]", "simulate a program without a daemon"],
  ["replay PLAN TRACE", "replay a recorded trace without dispatching"],
  ["run PROGRAM [SUBJECT] [--objective FILE] [--id ID]", "start a run with a run id"],
  ["batch PLAN WORK --id ID [--objective FILE]", "start a bounded batch of program runs"],
  ["show ID", "inspect a run"],
  ["list", "list runs"],
  [
    "receipt ID RECEIPT",
    "deliver an external action receipt; use seatd reconcile ID RECEIPT after a lost reply",
  ],
  ["answer ID RECEIPT", "compatibility alias for receipt ID RECEIPT"],
  ["cancel ID", "cancel a run"],
] as const;

export const WORKFLOW_NOTES = [
  "Use seatd build, check, test and replay PLAN TRACE offline. Replay ID reads a stored run.",
  "Build writes the plan to stdout unless -o names a file. Pass --modules FILE for authoring libraries and --map PATH for a lowering map.",
  "Live commands use the daemon socket at the selected root. Pass --root DIR to select another root.",
  "Use --role ROLE only for delegated work.",
  "Only build trusted code. Pass --remote before the command to use another host.",
  "Results are JSON on stdout (exit 0). Errors go to stderr (exit 1).",
] as const;
