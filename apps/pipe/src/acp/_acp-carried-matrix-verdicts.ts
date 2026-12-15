import type { Ordering, Played } from "./_acp-carried-matrix-scene.ts";

/*
 * What every play of the ordering matrix must leave (`_acp-carried-matrix-scene.ts`), whatever its order of events,
 * as plain values for the test to hold the play to. One decision is stated here for live, detached and resumed
 * rows: a row's Stop is granted only on evidence of its one launch, read whole, and anything less is refused with
 * nothing signalled. So the later command, a launch of its own row's alone in every play, is always stopped and
 * alone exits, and the earlier command is stopped only in a play with no fault.
 */

const REFUSALS = {
  ambiguous: "stop_task: more than one command could belong to this task, so nothing was stopped",
  unverified:
    "stop_task: seatd-pipe could not verify which processes are this command's, so nothing was stopped",
  unversioned: "stop_task: unknown, record from an older build, so nothing was stopped",
} as const;

/** What the earlier command's Stop is answered: granted, or refused and why. */
type Verdict = "stopped" | keyof typeof REFUSALS;

/** What Desktop is answered for a Stop, as far as a play holds it to. */
type Answer = { readonly subtype: "success" } | { readonly subtype: "error"; readonly error: string };

interface Expected {
  readonly replies: { readonly earlier: Answer; readonly later: Answer; readonly claimant?: Answer };
  /** Whether the earlier command still runs once both Stops were answered. */
  readonly isEarlierRunning: boolean;
  /** Of the play's rows, the ones Desktop's last list of running rows holds, earlier row first. */
  readonly listed: string[];
  /** The terminal statuses the earlier row was told. */
  readonly earlierEnds: string[];
}

/**
 * What a play's fault makes of the earlier command's Stop. A folder whose owner record could not be read before the
 * session was resumed is nobody's to take over: the translator that resumed never held its row, so it answers by
 * what the folder is, and does not list the row.
 */
function verdictOf(ordering: Ordering): Verdict {
  const { fault, at, first, states } = ordering;
  if (fault === "none") {
    return "stopped";
  }
  if (fault === "duplicate" || fault === "claim") {
    return "ambiguous";
  }
  const stateAtStop = { earlier: states[0], later: states[1] }[first];
  const isBeforeResume = at === "beforeLoss" || at === "afterLoss";
  if (fault === "ownerUnread" && stateAtStop === "resumed" && isBeforeResume) {
    return "unversioned";
  }
  return "unverified";
}

function answerOf(verdict: Verdict): Answer {
  if (verdict === "stopped") {
    return { subtype: "success" };
  }
  return { subtype: "error", error: REFUSALS[verdict] };
}

/** What the play of `ordering` must have left. */
function expectedOf(ordering: Ordering, left: Played): Expected {
  const verdict = verdictOf(ordering);
  const listed: string[] = [];
  const earlierEnds: string[] = [];
  if (verdict === "stopped") {
    earlierEnds.push("stopped");
  } else if (verdict !== "unversioned") {
    listed.push(left.earlier.row);
  }
  const replies = { earlier: answerOf(verdict), later: answerOf("stopped") };
  if (left.claimant === undefined) {
    return { replies, isEarlierRunning: verdict !== "stopped", listed, earlierEnds };
  }
  listed.push(left.claimant);
  return {
    replies: { ...replies, claimant: answerOf("ambiguous") },
    isEarlierRunning: true,
    listed,
    earlierEnds,
  };
}

export { expectedOf };
