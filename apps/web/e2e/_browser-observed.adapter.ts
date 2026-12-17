interface Waiter {
  isMet(): boolean;
  resume(): void;
}

/**
 * What a browser test waits for at the transport. The code that makes an observation says so with `changed()`,
 * and whoever waits resumes at that moment. No pause is polled and no deadline is set here, so no machine's
 * speed decides whether the observation counts; a wait that never ends is ended by the test's own timeout.
 */
class Observed {
  readonly #waiters: Waiter[] = [];

  /** Call after every change to what is observed: a socket opened or closed, a message held, a reply read. */
  changed(): void {
    for (const waiter of this.#waiters.splice(0)) {
      if (waiter.isMet()) {
        waiter.resume();
      } else {
        this.#waiters.push(waiter);
      }
    }
  }

  /** Resolves at once when `isMet` already holds, else at the first `changed()` after which it does. */
  when(isMet: () => boolean): Promise<void> {
    if (isMet()) {
      return Promise.resolve();
    }
    return new Promise((resume) => {
      this.#waiters.push({ isMet, resume });
    });
  }
}

export { Observed };
