import { arrayField, isJsonRecord, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgySettings } from "../../acp/agy-connection.types.ts";
import type { AgyPipeDeps, AgyProgram } from "./agy-pipe.types.ts";

/** One process the driver started. */
class FakeProgram implements AgyProgram {
  readonly id: string = crypto.randomUUID();
  readonly conversation: string | undefined;
  readonly settings: AgySettings;
  readonly said: string[] = [];
  readonly end: PromiseWithResolvers<void> = Promise.withResolvers<void>();
  readonly onLine: (line: string) => void;
  isInterrupted: boolean;
  isKilled: boolean;
  /** Whether it takes a while to end once it is interrupted: the test ends it, with `close`. */
  isSlowToEnd: boolean;

  constructor(options: Parameters<AgyPipeDeps["start"]>[0]) {
    this.conversation = options.conversation;
    this.settings = options.settings;
    this.onLine = options.onLine;
    this.isInterrupted = false;
    this.isKilled = false;
    this.isSlowToEnd = false;
  }

  get exited(): Promise<void> {
    return this.end.promise;
  }

  isOver(): boolean {
    return Bun.peek.status(this.end.promise) !== "pending";
  }

  write(record: JsonRecord): void {
    this.onLine(JSON.stringify(record));
  }

  say(line: string): boolean {
    const record: unknown = JSON.parse(line);
    if (isJsonRecord(record)) {
      const [block] = arrayField(recordField(record, "message"), "content").filter(isJsonRecord);
      this.said.push(stringField(block, "text") ?? "");
    }
    return true;
  }

  interrupt(): void {
    this.isInterrupted = true;
    if (!this.isSlowToEnd) {
      this.end.resolve();
    }
  }

  close(): void {
    this.end.resolve();
  }

  kill(): void {
    this.isKilled = true;
    this.end.resolve();
  }
}

export { FakeProgram };
