import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { FakeProgram } from "./_agy-fake-program.ts";
import { AgyPipe } from "./agy-pipe.service.ts";
import type {
  AgyCall,
  AgyEvent,
  AgyHookEvent,
  AgyPipeDeps,
  AgyProgram,
  AgySettings,
} from "./agy-pipe.types.ts";

/* An `agy` that is only its lines, its hooks and its transcript, for the driver of its pipe. */

const ROOT = "conversation-1";

interface HookOptions {
  readonly conversation?: string;
  readonly call?: AgyCall;
  readonly step?: number;
  readonly isIdle?: boolean;
}

class AgyWorld {
  readonly programs: FakeProgram[] = [];
  readonly events: AgyEvent[] = [];
  /** Steps written to the transcript and not read yet. */
  readonly unread: WakeupTranscriptStep[] = [];
  readonly pipe: AgyPipe;
  foregroundStops = 0;
  losses = 0;

  constructor(settings: AgySettings = {}) {
    this.pipe = new AgyPipe(
      {
        start: (options: Parameters<AgyPipeDeps["start"]>[0]): AgyProgram => {
          const program = new FakeProgram(options);
          this.programs.push(program);
          queueMicrotask((): void =>
            program.write(
              wireObject([
                ["event", "init"],
                ["conversation_id", options.conversation ?? ROOT],
              ]),
            ),
          );
          return program;
        },
        readTranscript: (): Promise<void> => {
          for (const step of this.unread.splice(0)) {
            this.pipe.step(step);
          }
          return Promise.resolve();
        },
        stopForeground: (): void => {
          this.foregroundStops += 1;
        },
        tell: (event: AgyEvent): void => {
          this.events.push(event);
        },
        onLost: (): void => {
          this.losses += 1;
        },
        log: (line: string): void => {
          throw new Error(line);
        },
      },
      settings,
    );
  }

  /** Sends a message whose answer the test does not wait for; a rejection still fails the test. */
  give(text: string, history?: string): void {
    this.pipe.send(text, history).catch((error: unknown): void => {
      queueMicrotask((): never => {
        throw error;
      });
    });
  }

  /** Runs one hook; `reply` stays undefined for as long as `agy` is left waiting on it. */
  async hook(event: AgyHookEvent, options: HookOptions = {}): Promise<{ reply: JsonRecord | undefined }> {
    const run: { reply: JsonRecord | undefined } = { reply: undefined };
    this.pipe.hook({
      event,
      conversation: options.conversation ?? ROOT,
      root: ROOT,
      call: options.call,
      step: options.step,
      isIdle: options.isIdle === true,
      answer: (reply: JsonRecord): void => {
        run.reply = reply;
      },
    });
    await this.pipe.chain;
    return run;
  }

  /** The newest process writes a line. */
  async say(record: JsonRecord): Promise<void> {
    this.programs.at(-1)?.write(record);
    await this.pipe.chain;
  }

  words(): string {
    let words = "";
    for (const event of this.events) {
      if (event.kind === "text") {
        words += event.text;
      }
    }
    return words;
  }
}

export { AgyWorld, ROOT };
