import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { AgyBackground, type AgyBackgroundOptions } from "./agy-background.service.ts";
import {
  ENDED_WITH_AGY,
  endedWithAgyOf,
  READS_ON,
  stillRunningOf,
  WORD_CAME,
} from "./agy-hand-over-words.policy.ts";
import type { AgyHookRun, AgyLine, AgyPipeDeps, AgyProgram } from "./agy-pipe.types.ts";
import type { AgyIntake } from "./agy-pipe-intake.service.ts";
import type { AgyRunner } from "./agy-pipe-runner.service.ts";
import type { AgyTurn } from "./agy-pipe-turn.service.ts";
import type { AgyWord } from "./agy-words.policy.ts";

/*
 * What the conversation runs in the background, and in which of its processes. `agy` takes a model and an effort only
 * as it starts, and what it left running would end with it. So a process with work left when either changes is parked:
 * it stays, waiting in its `Stop` hook, and another takes the conversation up.
 *
 * What ends in a parked process leaves its word in the conversation's folder, where the newest process reads it before
 * its next model call (agy 1.6.4). That folder is looked in for as long as a process is parked, and `agy` is woken for
 * a word only once it lies there. A parked process with nothing left to run is killed some looks later, when its last
 * word is written: asked to end, it would write in a conversation that is another's by now.
 */

const QUIET_LOOKS = 10;

interface AgyHandOverOptions extends Pick<AgyPipeDeps, "unreadWords" | "nextLook" | "log"> {
  readonly runner: AgyRunner;
  readonly turn: AgyTurn;
  readonly intake: AgyIntake;
  readonly background: AgyBackgroundOptions;
  take(next: () => Promise<void>): void;
}

interface Parked {
  readonly background: AgyBackground;
  /** The looks in a row that found nothing running in it. */
  quietLooks: number;
}

class AgyHandOver {
  readonly options: AgyHandOverOptions;
  readonly parked = new Map<AgyProgram, Parked>();
  /** What the parked processes started, by the names `agy` gave it. */
  readonly names = new Set<string>();
  /** The words `agy` was woken for: one it leaves unread wakes it once. */
  readonly told = new Set<string>();
  /** What was running in a parked process that ended by itself, until `agy` is woken for it. */
  lost: readonly string[] = [];
  /** What the newest process left running. */
  current: AgyBackground;
  /** Whether no process has the conversation since one was parked. */
  isLeft: boolean;
  isLooking: boolean;

  constructor(options: AgyHandOverOptions) {
    this.options = options;
    this.current = new AgyBackground(options.background);
    this.isLeft = false;
    this.isLooking = false;
  }

  /** Whether a message waits that is for the next process: the running one started under other settings. */
  isNextAwaited(): boolean {
    return this.options.runner.isOutdated() && this.options.intake.messages.length > 0;
  }

  /** The settings changed. An `agy` that only waits on background work leaves the conversation now. */
  configured(): void {
    if (this.current.isHolding() && this.options.runner.isOutdated()) {
      this.park();
    }
  }

  /** `agy` would stop with work left: it waits in that hook, and leaves the conversation if its settings are old. */
  hold(run: AgyHookRun): void {
    const { current } = this;
    if (this.options.runner.isOutdated()) {
      this.park();
    }
    current.hold(run);
  }

  park(): void {
    const { runner, turn, intake } = this.options;
    const background = this.current;
    const program = runner.leave();
    if (program === undefined) {
      return;
    }
    for (const name of background.park()) {
      this.names.add(name);
    }
    this.parked.set(program, { background, quietLooks: 0 });
    const gone = (): void => background.letGo();
    program.exited.then(gone, gone);
    this.current = new AgyBackground(this.options.background);
    this.isLeft = true;
    turn.phase = "idle";
    if (intake.messages.length > 0) {
      turn.follow(turn.sayNext());
    }
    this.lookLater();
  }

  isAnythingToHear(): boolean {
    return this.parked.size > 0 || this.lost.length > 0;
  }

  lookLater(): void {
    if (this.isLooking || !this.isAnythingToHear()) {
      return;
    }
    this.isLooking = true;
    this.options.nextLook().then(
      (): void =>
        this.options.take(async () => {
          this.isLooking = false;
          await this.look();
          this.lookLater();
        }),
      this.options.log,
    );
  }

  /** Has `agy` read what came, once it is not in the middle of something, and ends what is parked for nothing. */
  async look(): Promise<void> {
    const { runner, turn, unreadWords } = this.options;
    if (!this.isAnythingToHear() || runner.conversation === undefined) {
      return;
    }
    const unread = await unreadWords(runner.conversation);
    const words = unread.filter(({ id, name }) => this.names.has(name) && !this.told.has(id));
    if (words.length > 0 || this.lost.length > 0) {
      if (turn.phase === "idle") {
        this.tell(words);
        turn.follow(turn.say({ text: WORD_CAME }));
      } else if (this.current.isHolding()) {
        this.tell(words);
        this.current.goOn(READS_ON);
      }
      return;
    }
    this.retire();
  }

  tell(words: readonly AgyWord[]): void {
    for (const { id } of words) {
      this.told.add(id);
    }
    if (this.lost.length > 0) {
      this.options.intake.tell({ text: endedWithAgyOf(this.lost) });
      this.lost = [];
    }
  }

  retire(): void {
    for (const [program, parked] of this.parked) {
      parked.quietLooks += 1;
      if (parked.background.isAnythingRunning()) {
        parked.quietLooks = 0;
      } else if (parked.quietLooks > QUIET_LOOKS) {
        this.parked.delete(program);
        program.kill();
      }
    }
  }

  /** `agy` says as it starts that all it ran was stopped, which is not so of what a parked process runs. */
  started(): void {
    this.isLeft = false;
    const running = [...this.parked.values()].flatMap(({ background }) => background.names());
    if (running.length > 0) {
      this.options.intake.tell({ text: stillRunningOf(running) });
    }
  }

  line(program: AgyProgram, line: AgyLine): void {
    if (line.kind === "ended") {
      this.parked.get(program)?.background.over(line.step);
    }
  }

  step(step: WakeupTranscriptStep): void {
    this.current.step(step);
    if (step.kind === "wakeup_message") {
      for (const { background } of this.parked.values()) {
        background.step(step);
      }
    }
  }

  /** The parked process that runs the subagent. One first heard of before another process runs is the last one's. */
  parkedOf(conversation: string): AgyBackground | undefined {
    const all = [...this.parked.values()].map(({ background }) => background);
    const known = all.find(({ subagents }) => subagents.running.has(conversation));
    if (known === undefined && this.isLeft && conversation !== this.options.runner.conversation) {
      return all.at(-1);
    }
    return known;
  }

  /**
   * Takes a hook that a subagent runs, which names a conversation of its own; false for the conversation's own hook,
   * and for one of a process that ended (`isOver`).
   */
  hook(run: AgyHookRun, isOver: boolean): boolean {
    const background = this.parkedOf(run.conversation);
    if (background !== undefined) {
      this.names.add(run.conversation);
      background.hook(run);
      return true;
    }
    if (isOver || run.conversation === this.options.runner.conversation) {
      return false;
    }
    this.current.hook(run);
    return true;
  }

  stopSubagent(conversation: string): boolean {
    return (this.parkedOf(conversation) ?? this.current).subagents.stop(conversation);
  }

  /** A parked process that ended by itself took its subagents with it, and maybe its commands. */
  exited(program: AgyProgram): void {
    const background = this.parked.get(program)?.background;
    this.parked.delete(program);
    if (background !== undefined) {
      this.lost = [...this.lost, ...background.names()];
      for (const conversation of background.subagents.running) {
        this.options.background.output.stopped(conversation, ENDED_WITH_AGY);
      }
      this.lookLater();
    }
  }

  /** The session is over, and every process with what it runs. */
  close(): void {
    for (const program of this.parked.keys()) {
      program.close();
    }
    this.parked.clear();
    this.lost = [];
  }
}

export { AgyHandOver };
