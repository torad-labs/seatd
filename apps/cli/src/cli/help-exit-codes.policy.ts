import type { CommandName } from "./command-spec.policy.ts";
import { EXIT_CODE } from "./exit-codes.policy.ts";
import { WAIT_TIMEOUT_LABEL } from "./wait-help.policy.ts";

/* What each command exits with, and what every code means there, for its help page. */

/** One exit code a command can end with, and what it means there. */
interface HelpExitCode {
  readonly code: number;
  readonly label: string;
}

/** Commands the daemon can answer about a seat, message or session it does not know: exit 3. */
const UNKNOWN_EXIT_COMMANDS: ReadonlySet<CommandName> = new Set([
  "undeclare",
  "stop",
  "rename",
  "fleet",
  "attemptLeases",
  "taskSignals",
  "setModel",
  "setEffort",
  "answer",
  "resize",
  "resume",
  "restart",
  "respawn",
  "logOutput",
  "sendMessage",
  "deliveryStatus",
  "withdrawMessage",
  "status",
  "seatInfo",
  "seatProcessCheck",
  "readStyledScreen",
  "screenState",
  "sessionInspect",
  "sessionBind",
  "sessionClear",
  "resolve",
  "readScreen",
  "capture",
  "subscribe",
  "wait",
  "sendKey",
  "sendKeys",
  "type",
  "interrupt",
  "signal",
  "submitDraft",
  "seatUsage",
  "activityHistory",
]);

/** What exit 5 means on each command that can end with it: the outcome it waited for did not come. */
const AWAITED_FAILURE_LABELS: Partial<Record<CommandName, string>> = {
  fleet: "dispatch linked its brief, but the message failed, was unverifiable or its delivery is unknown",
  sendMessage: "the message failed, was unverifiable or did not settle under --wait",
  wait: WAIT_TIMEOUT_LABEL,
  submitDraft:
    "the draft was not submitted, or a look found none: NOT_CLEARED or SEAT_ENDED (Enter pressed once), or no key sent: DRAFT_CHANGED, DIALOG_OPEN, INPUT_HIDDEN, NO_DRAFT",
};

/** The exit codes relevant to one command, in the words its help page prints. */
function exitCodesOf(command: CommandName): readonly HelpExitCode[] {
  if (command === "attach") {
    return [
      { code: 0, label: "detached, or the seat exited" },
      { code: 1, label: "the connection was lost or never made" },
      { code: EXIT_CODE.usage, label: "bad invocation" },
    ];
  }
  const codes: HelpExitCode[] = [
    { code: EXIT_CODE.ok, label: "ok" },
    { code: EXIT_CODE.usage, label: "bad invocation" },
  ];
  // version answers 0 even when the daemon does not.
  if (command === "version") {
    return codes;
  }
  if (command === "upgrade") {
    codes.push({
      code: EXIT_CODE.refused,
      label:
        "refused with nothing replaced; settled a change an earlier run left cut off, and stopped there; or the build was replaced but a running daemon unit does not run it",
    });
    return codes;
  }
  if (UNKNOWN_EXIT_COMMANDS.has(command)) {
    codes.push({ code: EXIT_CODE.unknown, label: "unknown seat or message" });
  }
  if (command === "doctor") {
    codes.push({ code: EXIT_CODE.refused, label: "a check failed" });
    return codes;
  }
  if (command === "recover") {
    codes.push({ code: EXIT_CODE.refused, label: "refused, daemon unreachable, or any seat failed" });
    return codes;
  }
  codes.push({ code: EXIT_CODE.refused, label: "refused or daemon unreachable" });
  const awaited = AWAITED_FAILURE_LABELS[command];
  if (awaited !== undefined) {
    codes.push({ code: EXIT_CODE.deliveryFailed, label: awaited });
  }
  return codes;
}

/** The heading the top-level page lists a topic under. */

export type { HelpExitCode };
export { exitCodesOf };
