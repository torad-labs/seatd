import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { describeError } from "../../acp/acp-error.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type {
  AgyAnswer,
  AgyHookRun,
  AgyLine,
  AgyPhase,
  AgyPipeDeps,
  AgyProgram,
  AgySettings,
} from "./agy-pipe.types.ts";
import { AgyAsks } from "./agy-pipe-asks.service.ts";
import { AgyIntake } from "./agy-pipe-intake.service.ts";
import { agyLinesOf, messageLineOf } from "./agy-pipe-lines.policy.ts";
import { AgyOutput } from "./agy-pipe-output.service.ts";
import { AgySubagents } from "./agy-subagents.service.ts";

/*
 * One `agy` conversation, driven over `agy`'s own pipe and the hooks it runs (agy 1.6.2).
 *
 * The pipe takes a message only when the conversation is wholly idle, with nothing left running in the background. At
 * any other time a message goes in through a hook: before the next model call while `agy` works, and at once while it
 * only waits on background work, since its `Stop` hook is then left unanswered until there is something to go on with.
 *
 * An interrupt ends the process and every command it runs, and the next process takes the conversation up where it was.
 * With work in the background a stop ends the turn alone: the call it is in is ended, and `agy` is told to go no further.
 */

const STOPPED = "The user stopped this turn.";
const GOES_ON: JsonRecord = { decision: "continue", reason: "The user sent a new message." };
const LETS_END: JsonRecord = { decision: "" };
const ENDS_TURN: JsonRecord = { terminationBehavior: "terminate" };

class AgyPipe {
  readonly deps: AgyPipeDeps;
  readonly output: AgyOutput;
  readonly asks: AgyAsks;
  readonly intake = new AgyIntake();
  readonly subagents: AgySubagents;
  conversation: string | undefined;
  program: AgyProgram | undefined;
  ready: PromiseWithResolvers<string> | undefined;
  settings: AgySettings;
  started: AgySettings;
  phase: AgyPhase;
  turn: PromiseWithResolvers<AgyAnswer> | undefined;
  held: AgyHookRun | undefined;
  isStopping: boolean;
  /** What `agy` said and asked is taken in the order it came. */
  chain: Promise<void> = Promise.resolve();

  constructor(deps: AgyPipeDeps, settings: AgySettings) {
    this.deps = deps;
    this.settings = settings;
    this.started = settings;
    this.phase = "idle";
    this.isStopping = false;
    this.asks = new AgyAsks(deps.tell);
    this.subagents = new AgySubagents(this.asks);
    this.output = new AgyOutput((event) => {
      if (!this.isStopping || event.kind === "result") {
        deps.tell(event);
      }
    });
  }

  /** Starts `agy` on `conversation`, or on a new one, and answers with its id; rejects when it ends first. */
  open(conversation: string | undefined): Promise<string> {
    this.conversation = conversation;
    return this.start();
  }

  start(): Promise<string> {
    const ready = Promise.withResolvers<string>();
    this.ready = ready;
    this.started = this.settings;
    const program = this.deps.start({
      conversation: this.conversation,
      settings: this.settings,
      onLine: (text: string): void => {
        for (const line of agyLinesOf(text)) {
          this.take(() => this.line(line));
        }
      },
    });
    this.program = program;
    program.exited.then(
      (): void => this.take(() => this.exited(program)),
      (error: unknown): void => this.take(() => Promise.reject(error)),
    );
    return ready.promise;
  }

  /** Whether the settings hold from the next message on; not while background work would be lost to them. */
  configure(settings: AgySettings): boolean {
    if (this.hasBackground()) {
      return false;
    }
    this.settings = { ...this.settings, ...settings };
    return true;
  }

  /** Gives `agy` a message, with what it is told of the conversation before it, if anything. */
  async send(text: string, history?: string): Promise<AgyAnswer> {
    if (history !== undefined) {
      this.intake.recall(history);
    }
    this.turn ??= Promise.withResolvers<AgyAnswer>();
    const { turn } = this;
    if (this.phase === "idle") {
      this.phase = "working";
      await this.say(text);
    } else {
      this.intake.messages.push(text);
      this.release(GOES_ON);
    }
    return await turn.promise;
  }

  async say(text: string): Promise<void> {
    if (this.program !== undefined && this.started !== this.settings) {
      await this.end(this.program);
    }
    if (this.program === undefined) {
      try {
        await this.start();
      } catch (error: unknown) {
        // Its end already ended the turn (`exited`).
        this.deps.log(`seatd-pipe: ${describeError(error)}`);
        return;
      }
    }
    if (this.program?.say(messageLineOf(text)) === false) {
      this.finish({ kind: "lost" });
    }
  }

  /** Ends a process the conversation outlives. */
  async end(program: AgyProgram): Promise<void> {
    this.program = undefined;
    program.interrupt();
    await program.exited;
  }

  async stop(): Promise<void> {
    // Whoever gave a message `agy` has not read still has it to give.
    this.intake.messages = [];
    if (this.phase !== "working") {
      return;
    }
    if (!this.hasBackground() && this.program !== undefined) {
      await this.end(this.program);
      this.asks.waiting.clear();
      this.phase = "idle";
    } else {
      this.isStopping = true;
      this.asks.denyAll(STOPPED);
      this.deps.stopForeground();
    }
    this.finish({ kind: "stopped" });
  }

  close(): void {
    this.program?.close();
  }

  hasBackground(): boolean {
    return this.phase === "held" || this.output.background.size > 0 || this.subagents.running.size > 0;
  }

  take(next: () => Promise<void> | void): void {
    this.chain = this.chain.then(next).catch((error: unknown): void => {
      this.deps.log(`seatd-pipe: could not follow agy: ${describeError(error)}`);
    });
  }

  hook(run: AgyHookRun): void {
    this.take(async () => {
      if (run.conversation === this.conversation) {
        await this.rootHook(run);
      } else if (this.subagents.hook(run)) {
        this.release(LETS_END);
      }
    });
  }

  async rootHook(run: AgyHookRun): Promise<void> {
    if (run.event === "PreToolUse") {
      await this.asked(run);
    } else if (run.event === "PreInvocation") {
      run.answer(this.beforeModel());
    } else if (run.event === "Stop") {
      await this.stopped(run);
    } else if (this.isStopping) {
      run.answer(ENDS_TURN);
    } else {
      run.answer({});
    }
  }

  async asked(run: AgyHookRun): Promise<void> {
    if (this.isStopping) {
      run.answer({ decision: "deny", reason: STOPPED });
      return;
    }
    // The reply that made the call is in the transcript by now, with the thinking that is shown before it.
    await this.deps.readTranscript();
    if (run.call !== undefined && run.step !== undefined) {
      this.output.call(run.call, run.step);
    }
    this.asks.ask(run, undefined);
  }

  beforeModel(): JsonRecord {
    if (this.isStopping) {
      return ENDS_TURN;
    }
    return this.intake.take();
  }

  async stopped(run: AgyHookRun): Promise<void> {
    await this.deps.readTranscript();
    this.isStopping = false;
    if (this.intake.messages.length > 0) {
      run.answer(GOES_ON);
    } else if (run.isIdle) {
      // The pipe's own result follows, and ends the turn.
      run.answer(LETS_END);
    } else {
      this.phase = "held";
      this.held = run;
      this.finish({ kind: "done", usage: this.output.usage });
    }
  }

  /** Lets `agy` go on from where it waits on background work, when it does. */
  release(answer: JsonRecord): void {
    const { held } = this;
    if (held !== undefined) {
      this.held = undefined;
      this.phase = "working";
      held.answer(answer);
    }
  }

  step(step: WakeupTranscriptStep): void {
    if (step.kind === "checkpoint") {
      this.intake.compacted();
    }
    this.output.step(step);
  }

  async line(line: AgyLine): Promise<void> {
    if (line.kind === "ready") {
      this.conversation = line.conversation;
      this.ready?.resolve(line.conversation);
    } else if (line.kind === "result") {
      await this.ended(line);
    } else if (this.output.line(line)) {
      this.release(LETS_END);
    }
  }

  async ended(result: Extract<AgyLine, { readonly kind: "result" }>): Promise<void> {
    if (result.isInterrupted) {
      return;
    }
    await this.deps.readTranscript();
    if (result.error !== undefined) {
      this.phase = "idle";
      this.finish({ kind: "failed", message: result.error });
      return;
    }
    const late = this.intake.takeMessages();
    if (late !== undefined) {
      // Given after the last hook of the turn that just ended, so no hook took it.
      await this.say(late);
      return;
    }
    this.phase = "idle";
    this.finish({ kind: "done", usage: this.output.usage });
  }

  finish(answer: AgyAnswer): void {
    const { turn } = this;
    this.turn = undefined;
    turn?.resolve(answer);
  }

  exited(program: AgyProgram): void {
    if (program !== this.program) {
      return;
    }
    this.program = undefined;
    this.phase = "idle";
    this.held = undefined;
    this.asks.waiting.clear();
    this.ready?.reject(new Error("agy ended before it was ready"));
    this.finish({ kind: "lost" });
    this.deps.onLost();
  }
}

export { AgyPipe };
