import type { Result } from "#kernel/result.ts";

/**
 * What the declarations feature needs to know about the harness a provider names
 * (docs/harness-profiles.md section 4). The composition root answers it from the harness profiles.
 */
export interface HarnessRules {
  /** Optional program data; an undescribed program starts with plain terminal behavior. */
  harnessOf(provider: string): DeclaredHarness | undefined;
  /** The providers that take a declared endpoint, as a refusal names them. */
  readonly endpointProviders: readonly string[];
}

export interface DeclaredHarness {
  /** The text a started seat is woken with, without its carriage return; undefined: never woken. */
  readonly wakeText: string | undefined;
  /** Set when a caller may optionally declare a loopback endpoint in this variable. */
  readonly endpointEnvKey: string | undefined;
  readonly sessions: DeclaredSessions;
}

/** How a harness's sessions are started, kept and resumed (docs/cli-reference.md §3.3). */
export interface DeclaredSessions {
  /**
   * The argv a fresh start runs with, and the session the new process runs when that is known.
   * `newSessionId` is asked only when the start pins a new session.
   */
  freshStart(
    extraArgs: readonly string[],
    newSessionId: () => string,
  ): { readonly extraArgs: readonly string[]; readonly runningSessionId: string | undefined };
  /** The declared args a resume or restart keeps; its own argv goes after their options. */
  argsKeptOnResume(extraArgs: readonly string[]): readonly string[];
  /** The session the declared args name; undefined when they name none. */
  declaredSession(extraArgs: readonly string[]): string | undefined;
  /** The argv a resume adds to the options, or the reason it is refused; undefined when the harness never resumes. */
  readonly resume: ((sessionId: string | undefined) => Result<readonly string[], string>) | undefined;
  /** Whether a restart of a live seat asks which session it runs before it stops it. */
  readonly isRunningSessionAsked: boolean;
}
