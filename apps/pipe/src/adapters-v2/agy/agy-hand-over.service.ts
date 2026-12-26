import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import type { SubagentPlace } from "../../acp/agy-connection.types.ts";
import { AgyBackground, type AgyBackgroundOptions } from "./agy-background.service.ts";
import {
  ENDED_WITH_AGY,
  endedWithAgyOf,
  PERSON_ACTED,
  READS_ON,
  stillRunningOf,
  stoppedByPersonOf,
  WORD_CAME,
} from "./agy-hand-over-words.policy.ts";
import { GOES_ON } from "./agy-hook-answers.policy.ts";
import type { AgyHookRun, AgyLine, AgyMessage, AgyPipeDeps, AgyProgram } from "./agy-pipe.types.ts";
import type { AgyIntake } from "./agy-pipe-intake.service.ts";
import type { AgyRunner } from "./agy-pipe-runner.service.ts";
import type { AgyTurn } from "./agy-pipe-turn.service.ts";
import { SUBAGENT_STOPPED } from "./agy-subagents.service.ts";
import { type AgyWord, isWordOf } from "./agy-words.policy.ts";

/*
 * What the conversation runs in the background, and in which of its processes. `agy` takes its settings only
 * as it starts, and what it left running would end with it. So a process with work left when one changes is parked: it
 * stays, waiting in its `Stop` hook, and another takes the conversation up.
 *
 * What ends in a parked process leaves its word in the conversation's folder, where the newest process reads it before
 * its next model call (agy 1.6.4). That folder is looked in for as long as a process is parked, and `agy` is woken for
 * a word only once it lies there. A parked process with nothing left to run is killed some looks later, when its last
 * word is written: asked to end, it would write in a conversation that is another's by now.
 *
 * `agy` ends no subagent from outside but with its process, which takes all it runs along: a Stop of a subagent ends
 * the process at once when that runs nothing else, and otherwise has the subagent end at its next step.
 */

const QUIET_LOOKS = 10;

interface AgyHandOverOptions
  extends Pick<AgyPipeDeps, "unreadWords" | "nextLook" | "stopCommands" | "onLost" | "log"> {
  readonly runner: AgyRunner;
  readonly turn: AgyTurn;
  readonly intake: AgyIntake;
  readonly background: AgyBackgroundOptions;
  take(next: () => Promise<void>): void;
  /** Ends the newest process with all it runs. The conversation goes on in the next one. */
  endProcess(): Promise<void>;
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
  isLooking: boolean;

  constructor(options: AgyHandOverOptions) {
    this.options = options;
    this.current = new AgyBackground(options.background);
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

  /** Gives `agy` a message: over the pipe when it waits for one there, and before its next model call otherwise. */
  give(message: AgyMessage): void {
    const { turn, intake } = this.options;
    if (turn.phase === "idle") {
      turn.follow(turn.say(message));
    } else {
      intake.messages.push(message);
      this.current.goOn(GOES_ON);
    }
  }

  /** Has `agy` act on what the person did in Desktop. Nobody waits for the turn that comes of it. */
  act(text: string): void {
    this.options.intake.tell({ text });
    this.give({ text: PERSON_ACTED });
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
    const words = unread.filter(
      (word) => !this.told.has(word.id) && [...this.names].some((name) => isWordOf(word, name)),
    );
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

  /**
   * `agy` says as it starts that all it ran was stopped, which is not so of what a parked process runs. A task whose
   * word lies in the conversation's folder is over, though the process may say so only later.
   */
  async started(conversation: string): Promise<void> {
    if (this.parked.size === 0) {
      return;
    }
    const words = await this.options.unreadWords(conversation);
    const running = [...this.parked.values()].flatMap(({ background }) =>
      background.namesBut((task) => words.some((word) => isWordOf(word, task))),
    );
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

  /** What the parked process left running that runs the subagent. */
  parkedOf(conversation: string): AgyBackground | undefined {
    const all = [...this.parked.values()].map(({ background }) => background);
    return all.find(({ subagents }) => subagents.running.has(conversation));
  }

  /** The parked process that ran the hook, by its own name or, where the hook gives none, by the subagent's. */
  ownerOf(run: AgyHookRun): AgyBackground | undefined {
    if (run.process === undefined) {
      return this.parkedOf(run.conversation);
    }
    return [...this.parked].find(([program]) => program.id === run.process)?.[1].background;
  }

  /**
   * Takes a hook that a subagent runs, which names a conversation of its own; false for the conversation's own hook,
   * and for one of a process that ended (`isOver`).
   */
  hook(run: AgyHookRun, isOver: boolean): boolean {
    const background = this.ownerOf(run);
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

  /** Where the subagent runs; nothing when none runs by that name. */
  placeOf(conversation: string): SubagentPlace | undefined {
    const parked = this.parkedOf(conversation);
    const background = parked ?? this.current;
    if (!background.subagents.running.has(conversation)) {
      return undefined;
    }
    return {
      beside: background.names().filter((name) => name !== conversation),
      isInTurn: parked === undefined && !background.isHolding(),
      isParked: parked !== undefined,
    };
  }

  stopSubagent(conversation: string): boolean {
    const place = this.placeOf(conversation);
    const isRunning = (this.parkedOf(conversation) ?? this.current).subagents.stop(conversation);
    if (place?.beside.length === 0 && !place.isInTurn) {
      this.endWithProcess(conversation, (): void => undefined);
    }
    return isRunning;
  }

  /** Ends the process that runs the subagent with all it runs; `ended` is told each command seen to have ended. */
  endWithProcess(conversation: string, ended: (task: string) => void): void {
    const { background: edges, intake, turn, log } = this.options;
    const background = this.parkedOf(conversation) ?? this.current;
    const others = background.names().filter((name) => name !== conversation);
    const commands = [...background.running].flatMap(([step, task]) => {
      const call = edges.output.calls.get(step);
      if (call === undefined) {
        return [];
      }
      return [{ call, task }];
    });
    for (const subagent of background.subagents.running) {
      edges.asks.refuseOf(subagent, SUBAGENT_STOPPED);
      edges.output.stopped(subagent, SUBAGENT_STOPPED);
    }
    this.options.stopCommands(commands.map(({ call }) => call));
    intake.tell({ text: stoppedByPersonOf(conversation, others) });
    const program = [...this.parked].find(([, parked]) => parked.background === background)?.[0];
    if (program === undefined) {
      turn.follow(this.options.endProcess());
    } else {
      this.parked.delete(program);
      background.subagents.lost();
      program.kill();
    }
    for (const { call, task } of commands) {
      edges.commandEnds(call).then((hasEnded): void => {
        if (hasEnded) {
          ended(task);
        }
      }, log);
    }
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
      background.subagents.lost();
      this.lookLater();
    }
  }

  /** Whether the conversation outlives a turn that its newest process gave up, and that process. */
  isKept(): boolean {
    return (
      (this.options.turn.current !== undefined || this.parked.size > 0) && !this.current.isAnythingLeft()
    );
  }

  /** The connection is lost with its newest process. The commands of the others go on, as that one's do. */
  abandon(): void {
    for (const program of this.parked.keys()) {
      program.kill();
    }
    this.parked.clear();
    this.lost = [];
    this.options.onLost();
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
