const CHUNK_BYTES = 512;
/** A byte-transport result never stands in for an application receipt. */
type Transfer = "unwritten" | "partial" | "unknown" | "flushed";
type Endpoint = Pick<Bun.Subprocess<"pipe">, "stdin" | "exitCode" | "signalCode" | "exited">;

/**
 * One in-flight record at a time. The LF is a separate commit point: after a failed prefix
 * write there is no possibility that this writer supplied a whole JSON line.
 * Await both write and flush. Bun can reject either one asynchronously.
 */
class DirectWriter {
  readonly child: Endpoint;
  private closed: boolean;
  private active = false;
  constructor(child: Endpoint) {
    this.closed = false;
    this.child = child;
  }
  private ended(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }
  private async put(bytes: Uint8Array): Promise<void> {
    if (this.ended()) {
      throw new Error("Owner ended");
    }
    const steps: Array<number | Promise<number>> = [];
    try {
      steps.push(this.child.stdin.write(bytes));
      steps.push(this.child.stdin.flush());
    } catch (error: unknown) {
      steps.push(Promise.reject(error));
    }
    const [accepted] = await Promise.all(steps);
    if (accepted !== bytes.length) {
      throw new Error("Incomplete pipe write");
    }
  }
  async write(text: string): Promise<Transfer> {
    if (
      this.closed ||
      this.active ||
      this.ended() ||
      text.indexOf("\n") !== text.length - 1 ||
      text.length < 2
    ) {
      return "unwritten";
    }
    this.active = true;
    const bytes = new TextEncoder().encode(text);
    let result: Transfer = "unwritten";
    try {
      if (this.ended()) {
        return result;
      }
      result = "unknown";
      const split = Math.min(CHUNK_BYTES, bytes.length - 1);
      await this.put(bytes.subarray(0, split));
      result = "partial";
      if (split < bytes.length - 1) {
        await this.put(bytes.subarray(split, -1));
      }
      if (this.ended()) {
        throw new Error("Incomplete record");
      }
      result = "unknown";
      await this.put(bytes.subarray(-1));
      return "flushed";
    } catch (error: unknown) {
      if (!(error instanceof Error)) {
        throw error;
      }
      this.closed = true;
      try {
        await this.child.stdin.end();
      } catch (closeError: unknown) {
        if (!(closeError instanceof Error)) {
          throw closeError;
        }
      }
      return result;
    } finally {
      this.active = false;
    }
  }
}

export type { Transfer };
export { DirectWriter };
