import type { GuardViolation } from "@seatd/protocol/frame-guard";

/** The reason for each guard violation but the unknown verb, which names the verb it refused. */
const GUARD_REASONS: Readonly<Record<Exclude<GuardViolation, "unknownVerb">, string>> = {
  notAnObject: "frame is not an object",
  depthExceeded: "frame nests deeper than the protocol allows",
  nodeBudgetExceeded: "frame visits more nodes than the protocol allows",
  argsNotAnObject: "verb args must be an object",
  unknownErrorCode: "error frame carries no known error code",
  neitherVerbNorOk: "frame is neither a verb nor a reply",
};

/** The reason a frame the guard refused is answered with. */
function guardReasonOf(violation: GuardViolation, verb: string): string {
  if (violation === "unknownVerb") {
    return `${verb} is not a registered verb`;
  }
  return GUARD_REASONS[violation];
}

export { guardReasonOf };
