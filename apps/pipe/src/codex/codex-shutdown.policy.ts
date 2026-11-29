const CODEX_SHUTDOWN_GRACE_MS = 3000;

interface CodexShutdown extends Disposable {
  readonly signal: AbortSignal;
  readonly forced: Promise<void>;
  begin(exit: number): void;
  exitCode(): number;
}

interface ShutdownEdges {
  schedule(ms: number, expire: () => void): () => void;
  force(): Promise<void>;
}

/** The first signal lets the session close; either the deadline or a second signal forces cleanup once. */
function createCodexShutdown(edges: ShutdownEdges): CodexShutdown {
  const stopped = new AbortController();
  const forced = Promise.withResolvers<void>();
  let code = 0;
  let cancel: (() => void) | undefined;
  let isForced = false;
  const force = (): void => {
    if (isForced) {
      return;
    }
    isForced = true;
    cancel?.();
    void edges.force().then(forced.resolve, forced.reject);
  };
  return {
    signal: stopped.signal,
    forced: forced.promise,
    begin(exit: number): void {
      if (stopped.signal.aborted) {
        force();
        return;
      }
      code = exit;
      cancel = edges.schedule(CODEX_SHUTDOWN_GRACE_MS, force);
      stopped.abort();
    },
    exitCode: (): number => code,
    [Symbol.dispose](): void {
      cancel?.();
    },
  };
}

export { CODEX_SHUTDOWN_GRACE_MS, createCodexShutdown };
