import type { SubagentPlace } from "../../acp/agy-connection.types.ts";
import { AgyBackground, type AgyBackgroundOptions } from "./agy-background.service.ts";
import { PERSON_ACTED, stoppedByPersonOf } from "./agy-hand-over-words.policy.ts";
import { GOES_ON } from "./agy-hook-answers.policy.ts";
import type { AgyMessage, AgyPipeDeps } from "./agy-pipe.types.ts";
import type { AgyIntake } from "./agy-pipe-intake.service.ts";
import type { AgyTurn } from "./agy-pipe-turn.service.ts";
import { SUBAGENT_STOPPED } from "./agy-subagents.service.ts";

/*
 * A single process owns all steps of a conversation, including commands and subagents whose hooks
 * have not arrived. Never infer permission to start a second writer from an empty task list.
 */
interface AgyHandOverOptions extends Pick<AgyPipeDeps, "stopCommands" | "log"> {
  readonly turn: AgyTurn;
  readonly intake: AgyIntake;
  readonly background: AgyBackgroundOptions;
  endProcess(): Promise<void>;
}

class AgyHandOver {
  readonly options: AgyHandOverOptions;
  readonly current: AgyBackground;

  constructor(options: AgyHandOverOptions) {
    this.options = options;
    this.current = new AgyBackground(options.background);
  }

  /** An idle pipe takes a new turn. During a turn the next hook takes all steering in order. */
  give(message: AgyMessage): void {
    const { turn, intake } = this.options;
    if (turn.phase === "idle") {
      turn.follow(turn.say(message));
    } else {
      intake.messages.push(message);
      this.current.goOn(GOES_ON);
    }
  }

  act(text: string): void {
    this.options.intake.tell({ text });
    this.give({ text: PERSON_ACTED });
  }

  placeOf(conversation: string): SubagentPlace | undefined {
    const background = this.current;
    if (!background.subagents.running.has(conversation)) {
      return undefined;
    }
    return {
      beside: background.names().filter((name) => name !== conversation),
      isInTurn: !background.isHolding(),
      isParked: false,
    };
  }

  stopSubagent(conversation: string): boolean {
    return this.current.subagents.stop(conversation);
  }

  /** Ends the process that runs the subagent with all it runs; `ended` is told each command seen to have ended. */
  endWithProcess(conversation: string | undefined, ended: (task: string) => void): void {
    const { background: edges, intake, turn, log } = this.options;
    const background = this.current;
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
    if (conversation === undefined) {
      intake.tell({
        text: "The user chose to interrupt the previous Gemini process to apply pending changes. Check the results of interrupted operations before repeating them.",
      });
    } else {
      intake.tell({ text: stoppedByPersonOf(conversation, others) });
    }
    turn.follow(this.options.endProcess());
    for (const { call, task } of commands) {
      edges.commandEnds(call).then((hasEnded): void => {
        if (hasEnded) {
          ended(task);
        }
      }, log);
    }
  }
}

export { AgyHandOver };
