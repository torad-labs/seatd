/*
 * What a Stop came to, as the translator's log names it (`stopDiagnosticOf`). Desktop is told success of every Stop
 * that was looked into, one that ended its task and one that did not, so its reply alone tells a test nothing of that.
 */

const OUTCOME = /\soutcome=(?<outcome>\w+)/u;

/** The outcome logged with the answer to the Stop `requestId`; none when it was not answered. */
function stopOutcomeIn(logs: readonly string[], requestId: string): string | undefined {
  const answered = logs.findLast((line) =>
    line.startsWith(`seatd-pipe: stop_task answered (request=${requestId} `),
  );
  return OUTCOME.exec(answered ?? "")?.groups?.outcome;
}

interface CameTo {
  readonly response: { readonly subtype: "success" };
  readonly outcome: string;
}

/** A Stop (`StopTask`) that Desktop was told success of, and that came to `outcome`. */
function cameTo(outcome: string): CameTo {
  return { response: { subtype: "success" }, outcome };
}

export { cameTo, stopOutcomeIn };
