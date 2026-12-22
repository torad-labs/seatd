import type { TerminalTurnReading } from "@seatd/protocol/terminal-turn";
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
/** The terminal may end at any time, in a turn too, and is asked about at every so many looks. */
const LOOKS_APART = 4;

interface Sent extends TerminalInput {
  readonly messageId: string;
  /** How often it was offered to the terminal before this and never typed. */
  readonly refusals: number;
}

type Said = TerminalTurnReading["others"][number];

/** An input as a transcript's text is compared: with its whitespace collapsed. */
function plain({ text }: TerminalInput): string {
  return text.trim().replace(/\s+/gu, " ");
}

class TerminalBridge {
  readonly #daemon: TerminalDaemon;
  readonly #timer: PipeTimer;
  readonly #say: (event: TerminalEvent) => void;
  readonly #waiting: Sent[] = [];
  #open: Sent | undefined;
  #others = 0;
  #looks = 0;
  /** The program has left its terminal: nothing more is typed, and its transcript grows no more. */
  #isOver: boolean;
  /** Aborted once no more inputs come. */
  readonly #inputs = new AbortController();

  constructor(
    daemon: TerminalDaemon,
    options: { readonly timer: PipeTimer; say(event: TerminalEvent): void },
  ) {
    this.#daemon = daemon;
    this.#timer = options.timer;
    this.#say = options.say;
    this.#isOver = false;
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

  /** Until no more is to be followed, or the program has left its terminal and nothing more can be. */
  async follow(): Promise<void> {
    await runUntilDone(undefined, async (): Promise<LoopStep<undefined>> => {
      if (await this.#isDeserted()) {
        await this.#settle();
        return { kind: "done" };
      }
      if (this.isIdle && this.#inputs.signal.aborted) {
        return { kind: "done" };
      }
      await this.look();
      await this.#pause();
      return { kind: "continue", next: undefined };
    });
  }

  async #isDeserted(): Promise<boolean> {
    this.#looks += 1;
    if (this.#looks < LOOKS_APART) {
      return false;
    }
    this.#looks = 0;
    const alive = await this.#ask(() => this.#daemon.isAlive());
    return alive.kind === "refused" || !alive.value;
  }

  /** Reads what the transcript still says of what is out. What it leaves open then will never be told. */
  async #settle(): Promise<void> {
    this.#isOver = true;
    await runUntilDone(undefined, async (): Promise<LoopStep<undefined>> => {
      const subject = this.#open ?? this.#waiting[0];
      if (subject === undefined) {
        return { kind: "done" };
      }
      const before = this.#progress;
      await this.look();
      if (this.#progress === before) {
        this.#lose(subject, false);
      }
      return { kind: "continue", next: undefined };
    });
  }

  /** Changes whenever something is told, and only then. */
  get #progress(): string {
    return JSON.stringify([this.#open?.id, this.#others, this.#waiting.map(({ id }) => id)]);
  }

  get #mayResend(): boolean {
    return !(this.#isOver || this.#inputs.signal.aborted);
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
    } else if (this.#open === undefined && read.value.isUnsent && this.#mayResend) {
      await this.#resend(subject);
    } else if (this.#open === undefined) {
      await this.#began(subject, read.value);
    } else {
      await this.#went(read.value);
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

  async #began(subject: Sent, turn: TerminalTurnReading): Promise<void> {
    if (turn.state === "unbound") {
      this.#lose(subject, turn.isUnsent);
      return;
    }
    if (turn.state === "waiting" || turn.state === "queued") {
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
    await this.#went(turn);
  }

  /**
   * Which waiting inputs a text said to the program holds: those whose own record it is. `isUnsure` when one that may
   * have been typed has no record yet and could be it: the transcript will tell soon, and a guess could not be undone.
   */
  async #inputsIn(said: Said): Promise<{ readonly isUnsure: boolean; readonly inputs: readonly Sent[] }> {
    const candidates = this.#waiting.filter((input) => said.text.includes(plain(input)));
    const reads = await Promise.all(
      candidates.map((input) => this.#ask(() => this.#daemon.turn(input.messageId))),
    );
    return {
      isUnsure: reads.some((read) => read.kind === "answered" && read.value.state === "waiting"),
      inputs: candidates.filter((_, index) => {
        const read = reads[index];
        return read?.kind === "answered" && read.value.at === said.at;
      }),
    };
  }

  /** Tells whose words a text was. False when that cannot be said yet. */
  async #heard(said: Said): Promise<boolean> {
    const { isUnsure, inputs } = await this.#inputsIn(said);
    if (isUnsure) {
      return false;
    }
    let left = said.text;
    for (const input of inputs) {
      left = left.replace(plain(input), () => "");
      this.#waiting.splice(this.#waiting.indexOf(input), 1);
      this.#say({ event: "absorbed", input: input.id });
    }
    if (left.trim().length > 0) {
      this.#say({ event: "person" });
    }
    return true;
  }

  async #went(turn: TerminalTurnReading): Promise<void> {
    const next = turn.others[this.#others];
    if (next !== undefined) {
      if (await this.#heard(next)) {
        this.#others += 1;
        await this.#went(turn);
      }
      return;
    }
    if (turn.state === "ended" || turn.state === "unbound") {
      this.#open = undefined;
      if (turn.isInterrupted) {
        this.#say({ event: "ended", reply: null, isInterrupted: true });
      } else {
        this.#say({ event: "ended", reply: turn.reply });
      }
    }
  }
}

export { TerminalBridge };
