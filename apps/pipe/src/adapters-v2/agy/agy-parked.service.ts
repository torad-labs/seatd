import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import type { AgyBackground } from "./agy-background.service.ts";
import type { AgyHookRun, AgyProgram } from "./agy-pipe.types.ts";
import { type AgyWord, isWordOf } from "./agy-words.policy.ts";

/*
 * The processes that left the conversation to another and stay for what they run (`agy-hand-over.service.ts`). One with
 * nothing left to run is killed some looks later, when its last word is written: asked to end, it would write in a
 * conversation that is another's by now.
 */

const QUIET_LOOKS = 10;

interface Parked {
  readonly background: AgyBackground;
  /** The looks in a row that found nothing running in it. */
  quietLooks: number;
}

class AgyParked {
  readonly processes = new Map<AgyProgram, Parked>();
  /** What the processes started, by the names `agy` gave it. */
  readonly names = new Set<string>();

  isAny(): boolean {
    return this.processes.size > 0;
  }

  add(program: AgyProgram, background: AgyBackground): void {
    for (const name of background.park()) {
      this.names.add(name);
    }
    this.processes.set(program, { background, quietLooks: 0 });
    const gone = (): void => background.letGo();
    program.exited.then(gone, gone);
  }

  /** The process is over; what it left running, when it was one of these. */
  remove(program: AgyProgram): AgyBackground | undefined {
    const background = this.processes.get(program)?.background;
    this.processes.delete(program);
    return background;
  }

  /** Kills the process that runs `background`; false when that is none of these. */
  kill(background: AgyBackground): boolean {
    const program = [...this.processes].find(([, parked]) => parked.background === background)?.[0];
    if (program === undefined) {
      return false;
    }
    this.processes.delete(program);
    background.subagents.lost();
    program.kill();
    return true;
  }

  /** What the process left running that runs the subagent. */
  backgroundOf(conversation: string): AgyBackground | undefined {
    const all = [...this.processes.values()].map(({ background }) => background);
    return all.find(({ subagents }) => subagents.running.has(conversation));
  }

  /** The process that ran the hook, by its own name or, where the hook gives none, by the subagent's. */
  ownerOf(run: AgyHookRun): AgyBackground | undefined {
    if (run.process === undefined) {
      return this.backgroundOf(run.conversation);
    }
    return [...this.processes].find(([program]) => program.id === run.process)?.[1].background;
  }

  isNamedIn(word: AgyWord): boolean {
    return [...this.names].some((name) => isWordOf(word, name));
  }

  /** What still runs in them, but for what one of `words` says is over. */
  runningBut(words: readonly AgyWord[]): readonly string[] {
    return [...this.processes.values()].flatMap(({ background }) =>
      background.namesBut((task) => words.some((word) => isWordOf(word, task))),
    );
  }

  step(step: WakeupTranscriptStep): void {
    for (const { background } of this.processes.values()) {
      background.step(step);
    }
  }

  /** Counts a look, and kills each process that has had nothing to run for long enough. */
  retire(): void {
    for (const [program, parked] of this.processes) {
      parked.quietLooks += 1;
      if (parked.background.isAnythingRunning()) {
        parked.quietLooks = 0;
      } else if (parked.quietLooks > QUIET_LOOKS) {
        this.processes.delete(program);
        program.kill();
      }
    }
  }

  /** Lets every process go, each ended by `end`. */
  clear(end: (program: AgyProgram) => void): void {
    for (const program of this.processes.keys()) {
      end(program);
    }
    this.processes.clear();
  }
}

export { AgyParked };
