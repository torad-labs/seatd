import type { TerminalTurnReading } from "@seatd/protocol/managed-pipes";
import { type LoopStep, runUntilDone } from "../pipe/pipe-stream-drain.service.ts";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import type { Answer, TerminalDaemon, TerminalEvent, TerminalInput } from "./terminal-bridge.types.ts";

/*
 * A managed session whose program runs in a terminal, so that a person can take it over (docs/managed-pipes.md). The
 * bridge types each input there and then reads, through the daemon, what the program's own transcript says became of
 * it. A turn is told only once: when it began on one of these inputs, who else spoke in it, and how it ended.
 */

/** A transcript says nothing when it is written, so it is read this often while an input is out. */
const LOOK_MS = 500;

interface Sent extends TerminalInput {
  readonly messageId: string;
  /** How often it was offered to the terminal before this and never typed. */
  readonly refusals: number;
}

/** Whether a text somebody said to the program is this input. Both are read with their whitespace collapsed. */
function isOf(said: string, input: TerminalInput): boolean {
  return said.includes(input.text.trim().replace(/\s+/gu, " "));
}

class TerminalBridge {
  readonly #daemon: TerminalDaemon;
  readonly #timer: PipeTimer;
  readonly #say: (event: TerminalEvent) => void;
  readonly #waiting: Sent[] = [];
  #open: Sent | undefined;
  #others = 0;
  /** Aborted once no more inputs come. */
  readonly #inputs = new AbortController();

  constructor(
    daemon: TerminalDaemon,
    options: { readonly timer: PipeTimer; say(event: TerminalEvent): void },
  ) {
    this.#daemon = daemon;
    this.#timer = options.timer;
    this.#say = options.say;
  }

  get isIdle(): boolean {
    return this.#open === undefined && this.#waiting.length === 0;
  }

  async #ask<Value>(
    call: () => Promise<Answer<Value>>,
  ): Promise<Exclude<Answer<Value>, { kind: "unanswered" }>> {
    const answer = await call();
    if (answer.kind !== "unanswered") {
      return answer;
    }
    // The daemon restarts under a session, and the outbox knows a message it already has.
    await this.#pause();
    return await this.#ask(call);
  }

  #pause(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#timer.after(LOOK_MS, resolve);
    return promise;
  }

  async send(input: TerminalInput): Promise<void> {
    const sent = await this.#ask(() => this.#daemon.send(input));
    if (sent.kind === "refused") {
      this.#say({ event: "dropped", input: input.id });
      return;
    }
    this.#waiting.push({ ...input, messageId: sent.value, refusals: 0 });
  }

  /**
   * Offers again what was never typed: a person has a dialog open or a draft in the way, for as long as they like.
   * Nothing reached the program, so nothing can be said twice.
   */
  async #resend(subject: Sent): Promise<void> {
    const refusals = subject.refusals + 1;
    const { id, text } = subject;
    const sent = await this.#ask(() => this.#daemon.send({ id: `${id}#${refusals}`, text }));
    if (sent.kind === "refused") {
      this.#lose(subject, true);
      return;
    }
    this.#waiting[0] = { ...subject, messageId: sent.value, refusals };
  }

  /** No more inputs come: what is out is followed to its end, and then nothing is. */
  finish(): void {
    this.#inputs.abort();
  }

  async follow(): Promise<void> {
    await runUntilDone(undefined, async (): Promise<LoopStep<undefined>> => {
      if (this.#inputs.signal.aborted && this.isIdle) {
        return { kind: "done" };
      }
      await this.look();
      await this.#pause();
      return { kind: "continue", next: undefined };
    });
  }

  /** Reads once what became of the turn that runs, or of the next input when none does. */
  async look(): Promise<void> {
    const subject = this.#open ?? this.#waiting[0];
    if (subject === undefined) {
      return;
    }
    const read = await this.#ask(() => this.#daemon.turn(subject.messageId));
    if (read.kind === "refused") {
      this.#lose(subject, false);
    } else if (this.#open === undefined && read.value.isUnsent && !this.#inputs.signal.aborted) {
      await this.#resend(subject);
    } else if (this.#open === undefined) {
      this.#began(subject, read.value);
    } else {
      this.#went(read.value);
    }
  }

  #lose(subject: Sent, isUnsent: boolean): void {
    if (this.#open !== undefined) {
      this.#open = undefined;
      this.#say({ event: "ended", reply: null });
      return;
    }
    this.#waiting.shift();
    if (isUnsent) {
      this.#say({ event: "dropped", input: subject.id });
    } else {
      this.#say({ event: "uncertain", input: subject.id });
    }
  }

  #began(subject: Sent, turn: TerminalTurnReading): void {
    if (turn.state === "unbound") {
      this.#lose(subject, turn.isUnsent);
      return;
    }
    if (turn.state === "waiting") {
      return;
    }
    this.#waiting.shift();
    this.#open = subject;
    this.#others = 0;
    if (turn.isOpener) {
      this.#say({ event: "entered", input: subject.id });
    } else {
      this.#say({ event: "joined", input: subject.id });
    }
    this.#went(turn);
  }

  #went(turn: TerminalTurnReading): void {
    for (const said of turn.others.slice(this.#others)) {
      const index = this.#waiting.findIndex((input) => isOf(said, input));
      const [steer] = this.#waiting.splice(index, Number(index >= 0));
      if (steer === undefined) {
        this.#say({ event: "person" });
      } else {
        this.#say({ event: "absorbed", input: steer.id });
      }
    }
    this.#others = turn.others.length;
    if (turn.state === "ended" || turn.state === "unbound") {
      this.#open = undefined;
      this.#say({ event: "ended", reply: turn.reply });
    }
  }
}

export { TerminalBridge };
