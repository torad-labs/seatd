import type { Ordering, Press, Pressed, Role, Seen, Shown } from "./_acp-carried-matrix-scene.ts";

/*
 * What every play of the ordering matrix must leave (`_acp-carried-matrix-scene.ts`), whatever its order of events,
 * as plain values for the test to hold the play to: after each press of Stop, and once the play is over. One
 * decision is stated here for live, detached and resumed rows: a row's Stop is granted only on evidence of its one
 * launch, read whole, and anything less is refused with nothing signalled. So the later command, a launch of its own
 * row's alone in every play, is always stopped, and the earlier command is stopped only in a play with no fault.
 *
 * A press changes its own command and row and nothing else. A granted Stop leaves its command dead of SIGTERM, its
 * row told once that it was stopped, and listed no longer. A refused one leaves its command running and its row
 * listed, told no end. Either way the other command runs on, sent no signal, and its row is listed and told no end
 * until its own press.
 */

const REFUSALS = {
  ambiguous:
    "stop_task: more than one command could belong to this task, so nothing was stopped; press Stop again to choose what happens to it",
  unverified:
    "stop_task: seatd-pipe could not verify which processes are this command's, so nothing was stopped; press Stop again to choose what happens to it",
  unversioned:
    "stop_task: this command's launch was recorded by an older build, so nothing was stopped; press Stop again to choose what happens to it",
} as const;

/** What a row's Stop is answered: granted, or refused and why. */
type Verdict = "stopped" | keyof typeof REFUSALS;

interface Expected {
  /** Each press in the order it is made, and what it must leave before the next is made. */
  readonly presses: readonly { readonly press: Press; readonly left: Pressed }[];
  /** What the play must show once it is over. */
  readonly end: Seen;
}

/** A command no Stop was granted for: its shell runs, sent no signal, and its row was told no end. */
const RUNNING: Shown = { isRunning: true, endedBy: null, ends: [] };
/** A command whose Stop was granted: its shell died of the one signal a Stop sends, and its row was told so once. */
const STOPPED: Shown = { isRunning: false, endedBy: "SIGTERM", ends: ["stopped"] };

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

function answerOf(verdict: Verdict): Pressed["answer"] {
  if (verdict === "stopped") {
    return { subtype: "success", error: undefined };
  }
  return { subtype: "error", error: REFUSALS[verdict] };
}

function shownOf(isStopped: boolean): Shown {
  if (isStopped) {
    return STOPPED;
  }
  return RUNNING;
}

/** What the play of `ordering` must leave: after each of its presses, and at its end. */
function expectedOf(ordering: Ordering): Expected {
  const verdicts: Readonly<Record<Role, Verdict>> = {
    earlier: verdictOf(ordering),
    later: "stopped",
    // The row of another name claims the earlier command's launch, which is then no one row's to stop.
    claimant: "ambiguous",
  };
  const asked: Readonly<Record<Press, Role>> = {
    first: ordering.first,
    claimant: "claimant",
    second: ({ earlier: "later", later: "earlier" } as const)[ordering.first],
  };
  // A row is listed while it is held and running: the claimant in a play that has one, and the earlier row unless
  // the translator that resumed the session never held it.
  const held: readonly Role[] = (["earlier", "later", "claimant"] as const).filter(
    (role) =>
      (role !== "claimant" || ordering.fault === "claim") &&
      (role !== "earlier" || verdicts.earlier !== "unversioned"),
  );
  const order: readonly Press[] = (["first", "claimant", "second"] as const).filter(
    (press) => press !== "claimant" || ordering.fault === "claim",
  );
  const stopped = new Set<Role>();
  const presses = order.map((press) => {
    const role = asked[press];
    if (verdicts[role] === "stopped") {
      stopped.add(role);
    }
    const seen: Seen = {
      earlier: shownOf(stopped.has("earlier")),
      later: shownOf(stopped.has("later")),
      listed: held.filter((listed) => !stopped.has(listed)),
    };
    return { press, left: { answer: answerOf(verdicts[role]), seen } };
  });
  const last = presses.at(-1);
  if (last === undefined) {
    throw new Error("a play presses Stop");
  }
  return { presses, end: last.left.seen };
}

export { expectedOf };
