import { messageOf } from "@seatd/protocol/thrown-error";
import type { AgyAnswer, AgyMessage, AgyMessageAnswer, AgyPipeDeps, AgyProgram } from "./agy-pipe.types.ts";
import type { AgyIntake } from "./agy-pipe-intake.service.ts";
import { isUnknownConversation, messageLineOf } from "./agy-pipe-lines.policy.ts";
import type { AgyRunner } from "./agy-pipe-runner.service.ts";

/*
 * The turn under way, and the messages that go to `agy` over its pipe. Every message sent in a turn is settled with the
 * turn's end, whether `agy` was given the message or not.
 */

interface AgyTurnEdges extends Pick<AgyPipeDeps, "tell"> {
  /** `agy` does not find the conversation from where it is started now, so no later message can go on with it. */
  lost(): void;
  canReplace(): boolean;
}

class AgyTurn {
  readonly intake: AgyIntake;
  readonly runner: AgyRunner;
  readonly edges: AgyTurnEdges;
  current: PromiseWithResolvers<AgyAnswer> | undefined;
  private saying: AgyMessage | undefined;
  readonly waiting = new Set<() => void>();
  /**
   * `idle` while `agy` waits for a message on its pipe, with nothing under way; `saying` while a message is on its way
   * there, which may wait for a process to end and another to start; `busy` from then on.
   */
  #phase: "idle" | "saying" | "busy" = "idle";

  get phase(): "idle" | "saying" | "busy" {
    return this.#phase;
  }

  set phase(next: "idle" | "saying" | "busy") {
    this.#phase = next;
    if (next === "idle") {
      this.saying = undefined;
      for (const apply of this.waiting) {
        apply();
      }
      this.waiting.clear();
    }
  }

  atIdle(apply: () => void): void {
    if (this.phase === "idle") {
      apply();
    } else {
      this.waiting.add(apply);
    }
  }

  constructor(intake: AgyIntake, runner: AgyRunner, edges: AgyTurnEdges) {
    this.intake = intake;
    this.runner = runner;
    this.edges = edges;
    this.phase = "idle";
  }

  /** The end of the turn the message goes in: the one under way, or a new one. */
  async endOf(message: AgyMessage): Promise<AgyMessageAnswer> {
    this.current ??= Promise.withResolvers<AgyAnswer>();
    const answer = await this.current.promise;
    if (answer.kind === "done" || this.intake.given.has(message)) {
      return answer;
    }
    return { ...answer, isUngiven: true };
  }

  /** The turn is over, and its end is told later. What comes from here on is another turn's. */
  close(): PromiseWithResolvers<AgyAnswer> | undefined {
    const { current } = this;
    this.current = undefined;
    // Whoever gave a message `agy` was not given still has it to give.
    this.intake.messages = [];
    return current;
  }

  finish(answer: AgyAnswer): void {
    this.close()?.resolve(answer);
  }

  /** Not waited for: a process that has to start first says that it is ready through the driver's own chain. */
  follow(saying: Promise<void>): void {
    saying.catch((error: unknown): void => this.runner.deps.log(messageOf(error)));
  }

  async say(message: AgyMessage): Promise<void> {
    const { current } = this;
    const previous = this.runner.program;
    const isAfterRefusal = this.runner.hasGaveUpTurn && this.edges.canReplace();
    this.saying = message;
    this.phase = "saying";
    try {
      await this.runner.current({ canReplace: this.edges.canReplace() });
    } catch (error: unknown) {
      if (this.saying !== message) {
        return;
      }
      if (this.current !== current) {
        await this.sayNext();
        return;
      }
      this.phase = "idle";
      const reason = messageOf(error);
      if (isUnknownConversation(reason)) {
        this.finish({ kind: "lost" });
        this.edges.lost();
        return;
      }
      if (current === undefined) {
        // No turn of the person's waits for it.
        this.edges.tell({ kind: "text", text: reason });
      }
      this.finish({ kind: "failed", message: reason, canRetry: this.runner.canRetry });
      return;
    }
    if (this.saying !== message) {
      return;
    }
    if (this.current !== current) {
      // Stopped on its way: the message is not given, and what came after the stop is next.
      await this.sayNext();
      return;
    }
    await this.deliver(message, previous, isAfterRefusal);
  }

  private async deliver(
    message: AgyMessage,
    previous: AgyProgram | undefined,
    isAfterRefusal: boolean,
  ): Promise<void> {
    const { current } = this;
    const { program } = this.runner;
    if (program?.say(messageLineOf(message)) === true) {
      this.phase = "busy";
      this.runner.hasGaveUpTurn = false;
      this.intake.tellWith(message);
      this.intake.given.add(message);
    } else if (isAfterRefusal && (program === undefined || program === previous)) {
      // No write was accepted. Retire the old pipe before giving the new turn
      // its message; a Stop during that wait still owns this turn.
      await this.runner.end();
      if (this.saying !== message) {
        return;
      }
      if (this.current === current) {
        await this.say(message);
      } else {
        await this.sayNext();
      }
    } else {
      this.finish({ kind: "lost" });
    }
  }

  /** Gives `agy` the first message no hook took, or leaves it idle. */
  async sayNext(): Promise<void> {
    // The old turn has ended even if a message arrived after its last hook.
    // Publish settings and drop the old grants before runner.current() can replace the owner.
    this.phase = "idle";
    const next = this.intake.messages.shift();
    if (next !== undefined) {
      await this.say(next);
    }
  }

  /** Settles a turn `agy` gave up while keeping its pipe open (`stream-json`, agy 1.6.4). */
  gaveUp(refusal: string, options: { readonly canRetry: boolean; readonly isStopping: boolean }): void {
    const hasTurn = this.current !== undefined;
    this.runner.clearRefusal(hasTurn || options.isStopping);
    if (options.isStopping) {
      if (this.intake.messages.length > 0) {
        this.follow(this.sayNext());
      } else {
        this.phase = "idle";
      }
      return;
    }
    this.phase = "idle";
    if (hasTurn) {
      this.finish({ kind: "failed", message: refusal, canRetry: options.canRetry });
    } else {
      // It gave up what it began itself: nobody waits for an answer that says why.
      this.edges.tell({ kind: "text", text: refusal });
    }
  }
}

export { AgyTurn };
