/** A live external process that has registered a harness session it currently holds. */
export interface LiveSessionHolder {
  readonly pid: number;
}

/**
 * Reads the live-session registry a harness profile describes. Resuming a session an external process
 * still holds would duplicate one conversation, so the declarations service asks this before it starts.
 */
export interface LiveSessionRegistry {
  holderOf(provider: string, sessionId: string): LiveSessionHolder | undefined;
}
