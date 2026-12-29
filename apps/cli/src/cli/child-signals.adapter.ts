const PASSED_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

/**
 * How `child` exits, with each signal that would end this process passed on to it meanwhile: as it came, or as `sentAs`
 * for a child that takes only one kind as an orderly end.
 */
async function exitPassingSignals(
  child: Pick<Bun.Subprocess, "exited" | "kill">,
  sentAs?: "SIGTERM",
): Promise<number> {
  const listeners = PASSED_SIGNALS.map((signal) => {
    const pass = (): void => {
      child.kill(sentAs ?? signal);
    };
    process.on(signal, pass);
    return { signal, pass };
  });
  try {
    return await child.exited;
  } finally {
    for (const { signal, pass } of listeners) {
      process.off(signal, pass);
    }
  }
}

export { exitPassingSignals };
