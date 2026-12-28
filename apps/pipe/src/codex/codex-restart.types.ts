import type { JsonRecord } from "../acp/acp-json.types.ts";

/* What a session holds of restarting Codex with a connector change (`codex-restart.service.ts`). */

/** A connector change the person is told of once Codex has restarted with it (`codex-restart.service.ts`). */
interface RestartWaiter {
  readonly requestId: string;
  readonly answer: JsonRecord;
}

/** The open question whether to end what Codex runs to restart it now, and the running work it named, as it named it. */
interface RestartQuestion {
  readonly questionId: string;
  readonly named: ReadonlyMap<string, string>;
}

/**
 * The person's answer, and what they answered about: "restart" ends only the work named, "everything" ends whatever
 * runs, "wait" holds one change.
 */
interface RestartChoice {
  readonly answer: "restart" | "everything" | "wait";
  readonly named: ReadonlyMap<string, string>;
  readonly change: string;
}

/** What a session holds of restarts: the changes that wait for one, the one under way, and what the person said. */
interface CodexRestarts {
  /** Changes to be answered once Codex has restarted with them. */
  readonly restartWaiters: RestartWaiter[];
  /**
   * Codex is being restarted with no message in hand, and a message that comes waits until that is over; and whether
   * the person's Stop has ended one that waited, as it ends the one a Codex is started for.
   */
  restarting: { isStopTaken: boolean } | undefined;
  restartQuestion: RestartQuestion | undefined;
  restartChoice: RestartChoice | undefined;
}

export type { CodexRestarts };
