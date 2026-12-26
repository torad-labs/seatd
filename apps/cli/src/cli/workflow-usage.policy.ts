/** The workflow client owns argument parsing; its public commands as listed by seatd help. */
export const WORKFLOW_USAGE_LINE = [
  "workflow <action> [arguments]",
  "build, test and run workflow programs; run seatd workflow --help",
] as const;

export const WORKFLOW_ACTIONS = [
  ["build FILE --spec FILE [-o PLAN]", "compile a trusted program into a portable plan"],
  ["check PLAN --spec FILE", "verify a plan against its launch objective"],
  ["test PLAN FIXTURE --spec FILE", "simulate a program without a daemon"],
  ["replay PLAN TRACE --spec FILE", "replay a recorded trace without dispatching"],
  ["run PLAN SUBJECT --spec FILE --id ID", "start a run with a run id"],
  ["batch PLAN WORK --spec FILE --id ID", "start a bounded batch of program runs"],
  ["show ID", "inspect a run"],
  ["list", "list runs"],
  ["answer ID RECEIPT", "supply an application receipt for a pending operation"],
  ["cancel ID", "cancel a run"],
] as const;

export const WORKFLOW_NOTES = [
  "Build, check, test and replay are local. Run and the other live commands use seatd-workflows at <root>/workflows.sock.",
  "Build writes the plan to stdout unless -o names a file. Pass --modules FILE for authoring libraries and --map PATH for a lowering map.",
  "Live commands discover the daemon root; override with --root DIR. Only the host may admit or cancel a plan.",
  "Start seatd workflows at the daemon root for managed endpoints. Use --role ROLE only for delegated work.",
  "Only use code you trust. Pass --remote before workflow to use another host.",
  "Results are JSON on stdout (exit 0). Errors go to stderr (exit 1).",
] as const;
