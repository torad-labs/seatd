import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgyContext } from "../../acp/agy-connection.types.ts";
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
import type { AgyWord } from "./agy-words.policy.ts";

/* An `agy` that is only its lines, its hooks and its transcript, for the driver of its pipe. */

const ROOT = "conversation-1";
/** An effort no model takes. */
const UNKNOWN_EFFORT = "max";

interface HookOptions {
  readonly conversation?: string;
  readonly call?: AgyCall;
  readonly step?: number;
  readonly isIdle?: boolean;
  /** The process that runs it, by the order they were started in; not named when left out. */
  readonly from?: number;
  /** Settled once `agy` waits for the hook no more. */
  readonly gone?: Promise<void>;
}

/** What a process says first: that it takes messages, or why it does not start. */
function greet(program: FakeProgram, options: Parameters<AgyPipeDeps["start"]>[0]): void {
  if (options.settings.effort === UNKNOWN_EFFORT) {
    const error = `gemini-4-neon has no "${UNKNOWN_EFFORT}" effort (available: low, medium, high)`;
    program.write({ event: "result", result: { status: "ERROR", error } });
    program.close();
    return;
  }
  program.write(
    wireObject([
      ["event", "init"],
      ["conversation_id", options.conversation ?? ROOT],
    ]),
  );
}

class AgyWorld {
  readonly programs: FakeProgram[] = [];
  readonly events: AgyEvent[] = [];
  /** Steps written to the transcript and not read yet. */
  readonly unread: WakeupTranscriptStep[] = [];
  readonly pipe: AgyPipe;
  readonly stoppedCalls: string[] = [];
  /** Settled by the test as it ends a command, by the command's call; one with none here cannot be watched. */
  readonly commands = new Map<string, PromiseWithResolvers<boolean>>();
  readonly effortsRefused: string[] = [];
  /** The words in the conversation's folder that no process has read. */
  words: readonly AgyWord[] = [];
  /** Each wait for the time to look in that folder again. */
  readonly looks: PromiseWithResolvers<void>[] = [];
  losses = 0;

  /** A line logged fails the test, unless the test takes it. */
  constructor(settings: AgySettings = {}, log?: (line: string) => void) {
    this.pipe = new AgyPipe(
      {
        start: (options: Parameters<AgyPipeDeps["start"]>[0]): AgyProgram => {
          const program = new FakeProgram(options);
          this.programs.push(program);
          queueMicrotask((): void => greet(program, options));
          return program;
        },
        retryPasswordStore: (): Promise<boolean> => Promise.resolve(false),
        readTranscript: (): Promise<void> => {
          for (const step of this.unread.splice(0)) {
            this.pipe.step(step);
          }
          return Promise.resolve();
        },
        stopCommands: (calls: readonly string[]): void => {
          this.stoppedCalls.push(...calls);
        },
        commandEnds: (call: string): Promise<boolean> =>
          this.commands.get(call)?.promise ?? Promise.resolve(false),
        unreadWords: (): Promise<readonly AgyWord[]> => Promise.resolve(this.words),
        nextLook: (): Promise<void> => {
          const look = Promise.withResolvers<void>();
          this.looks.push(look);
          return look.promise;
        },
        onEffortRefused: (refusal: { readonly effort: string }): void => {
          this.effortsRefused.push(refusal.effort);
        },
        tell: (event: AgyEvent): void => {
          this.events.push(event);
        },
        onLost: (): void => {
          this.losses += 1;
        },
        log:
          log ??
          ((line: string): void => {
            throw new Error(line);
          }),
      },
      settings,
    );
  }

  /** Sends a message whose answer the test does not wait for; a rejection still fails the test. */
  give(text: string, context: readonly AgyContext[] = []): void {
    this.pipe.send({ text, context }).catch((error: unknown): void => {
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
      process: this.programs[options.from ?? -1]?.id,
      call: options.call,
      step: options.step,
      isIdle: options.isIdle === true,
      gone: options.gone ?? new Promise<void>((): void => undefined),
      answer: (reply: JsonRecord): void => {
        run.reply = reply;
      },
    });
    await this.pipe.chain;
    return run;
  }

  /** The newest process writes a line as it is, JSON or not. */
  async sayRaw(line: string): Promise<void> {
    this.programs.at(-1)?.onLine(line);
    await this.pipe.chain;
  }

  /** The newest process writes a line. */
  async say(record: JsonRecord): Promise<void> {
    this.programs.at(-1)?.write(record);
    await this.pipe.chain;
  }

  /** Time goes by for the folder to be looked in `times` times. */
  async look(times = 1): Promise<void> {
    for (let left = times; left > 0; left -= 1) {
      this.looks.shift()?.resolve();
      await Bun.sleep(0);
      await this.pipe.chain;
    }
  }

  said(): string {
    let words = "";
    for (const event of this.events) {
      if (event.kind === "text") {
        words += event.text;
      }
    }
    return words;
  }
}

export { AgyWorld, ROOT, UNKNOWN_EFFORT };
