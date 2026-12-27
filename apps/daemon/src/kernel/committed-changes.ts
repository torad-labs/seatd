/** Keyed, one-shot facts. Only the successful outer transaction can wake a reader. */
export class CommittedChanges<Fact> {
  private readonly readers = new Map<string, Set<(fact: Fact) => void>>();
  private pending: { key: string; fact: Fact }[] | undefined;

  next(key: string, signal: AbortSignal): Promise<Fact | undefined> {
    if (signal.aborted) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      const group = this.readers.get(key) ?? new Set<(fact: Fact) => void>();
      const cancel = (): void => finish(undefined);
      const finish = (fact: Fact | undefined): void => {
        signal.removeEventListener("abort", cancel);
        group.delete(finish);
        if (group.size === 0) {
          this.readers.delete(key);
        }
        resolve(fact);
      };
      group.add(finish);
      this.readers.set(key, group);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
  publish(key: string, fact: Fact): void {
    if (this.pending) {
      this.pending.push({ key, fact });
      return;
    }
    for (const finish of this.readers.get(key) ?? []) {
      finish(fact);
    }
  }
  transaction<Value>(commit: () => Value): Value {
    const prior = this.pending;
    const pending: { key: string; fact: Fact }[] = [];
    this.pending = pending;
    let value: Value;
    try {
      value = commit();
    } finally {
      this.pending = prior;
    }
    for (const { key, fact } of pending) {
      this.publish(key, fact);
    }
    return value;
  }
}
