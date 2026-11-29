interface ProcessEndHandlers {
  onExit(): void;
  onFatal(error: unknown): void;
}

/** The ends of this process that nothing planned for, and the one way to end it now. */
export interface ProcessEndPort {
  /**
   * Calls `onExit` as the process exits, however it exits, and `onFatal` with an error nothing caught or
   * the reason of a rejection nothing handled, in place of the runtime's own report. Returns the remover.
   */
  onEnd(handlers: ProcessEndHandlers): () => void;
  /** Ends the process now, with `code`. */
  exit(code: number): never;
}

export function createProcessEndAdapter(): ProcessEndPort {
  return {
    onEnd({ onExit, onFatal }: ProcessEndHandlers): () => void {
      // Their own functions, so removing them takes off only these, however many share the handlers.
      const onProcessExit = (): void => {
        onExit();
      };
      const onUncaught = (error: unknown): void => {
        onFatal(error);
      };
      process.on("exit", onProcessExit);
      process.on("uncaughtException", onUncaught);
      process.on("unhandledRejection", onUncaught);
      return () => {
        process.off("exit", onProcessExit);
        process.off("uncaughtException", onUncaught);
        process.off("unhandledRejection", onUncaught);
      };
    },

    exit(code: number): never {
      process.exit(code);
    },
  };
}
