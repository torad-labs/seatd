/** Session id and live working directory recorded by a running Claude or translator process in `<config>/sessions/<pid>.json`. */
interface LiveSessionRecord {
  readonly sessionId: string;
  readonly cwd: string | undefined;
}

export type { LiveSessionRecord };
