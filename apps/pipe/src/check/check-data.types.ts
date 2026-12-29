/*
 * What `seatd-pipe --check` knows about one agent, read from the agent's harness profile data
 * (`check-defaults.json`, overridden field by field by `harness-profiles.json`). Everything about the agent is here:
 * how Desktop launches the translator for it, what it is asked, where it says it read a message, and the bounds the
 * person's questions are held to. The questions themselves, and Desktop's side of the wire, are seatd's
 * (`check-questions.policy.ts`).
 */

/** A record is one the rule names when every `match` path holds that exact string; `textField` is where its text is. */
interface RecordRule {
  readonly match: Readonly<Record<string, string>>;
  readonly textField: string | undefined;
}

/**
 * What a mid-turn message waits for before it is sent: the agent's first command, its background one, the moment the
 * background one gave the agent back its turn, or the command that holds the first message's marker.
 */
type Anchor = "firstCommand" | "background" | "afterBackground" | "ownCommand";

/** One scenario's agent-facing words: the prompt, the reply word that ends it, and, mid-turn, when to send. */
interface ScenarioWords {
  readonly prompt: string;
  readonly reply: string;
  readonly anchor: Anchor | undefined;
  readonly delayMs: number;
  /**
   * For Send now: how long the check holds after the steered message before it sends the later one; for Stop on held
   * messages, after the last of them before it sends Stop.
   */
  readonly holdMs: number;
}

/** A message the check sends in more than one scenario: its text, with `{marker}`, and the word it asks back. */
interface CheckMessage {
  readonly text: string;
  readonly reply: string;
}

interface CheckTimes {
  /** How long the agent may take to start and open its conversation. */
  readonly startMs: number;
  /** How long one scenario may run before it is stopped and reported. */
  readonly scenarioMs: number;
  /** How long nothing must move before the next scenario starts. */
  readonly quietMs: number;
  /** How long a turn the check stopped, as Desktop stops one, may take to end. */
  readonly stopMs: number;
  /** How long the agent's own delete of the run's conversation may take. */
  readonly forgetMs: number;
  /**
   * How close a time the agent's transcript shows and one the check saw count as one moment. The transcript dates a
   * step in whole seconds and is written in batches at a step's boundary, so Desktop's echo of a message can be seen
   * up to this long before the record of the read it follows.
   */
  readonly sameMomentMs: number;
  /** How long a message held behind a change the person chose to wait for is watched, to see that it stays held. */
  readonly heldMs: number;
}

/** The person's "promptly", per measure, in milliseconds. */
interface CheckBounds {
  /** From the agent's reply to Desktop's result. */
  readonly turnEndMs: number;
  /** From Desktop sending a message to the translator giving it to the agent. */
  readonly givenMs: number;
  /** After a turn, from Desktop sending a message to the agent recording that it read it. */
  readonly readMs: number;
  /**
   * Mid-turn, from the end of the call the agent was in when the message reached it (or from its arrival, when the
   * agent was in no step) to the agent recording that it read it. The call's own length is never judged.
   */
  readonly afterStepMs: number;
  /** While the agent thinks, from the end of that thought, or the step a message waited behind, to its read. */
  readonly readAfterUpdateMs: number;
  /** From the agent's read of a message sent mid-turn to Desktop being shown it as taken in (its echo). */
  readonly echoMs: number;
  /** From Desktop's control request to its answer. */
  readonly answerMs: number;
  /** From Desktop being told that work in the background ended to the agent's words on it. */
  readonly broughtUpMs: number;
  /** From Desktop's stop of a command to no process of the run running it. */
  readonly stoppedMs: number;
}

/** The scenario names the check plays, in the order it plays them. */
type ScenarioName =
  | "replyEndsTurn"
  | "parallelCommands"
  | "midTurnForeground"
  | "midTurnBackground"
  | "midTurnWaiting"
  | "midTurnThinking"
  | "sendNow"
  | "heldAtStop"
  | "exitHolding"
  | "changeMidTurn"
  | "changeBackground"
  | "changeSubagent"
  | "changeStopTask"
  | "changeEndlessNow"
  | "changeEndlessKeep"
  | "changeEndlessWait"
  | "startsSession";

interface AgentCheck {
  /** The harness id this check belongs to, as the harness map names it. */
  readonly harness: string;
  /** The agent's executable name, as the translator finds it on PATH. */
  readonly agent: string;
  readonly isOnInstall: boolean;
  readonly isOnAgentChange: boolean;
  /** The arguments the translator is started with: the harness's own (`--agy`), then Desktop's. */
  readonly launch: readonly string[];
  /** The agent's transcript of a conversation, `~/`-relative or absolute, with `{session}`. */
  readonly transcript: string;
  /**
   * The agent's own command that deletes one conversation, as arguments after the agent's name, with `{session}` as
   * one whole argument; a run that is not kept asks it for the conversation it created. Empty when the agent has none,
   * and then a run deletes nothing of the agent's.
   */
  readonly forget: readonly string[];
  readonly read: RecordRule;
  /**
   * The transcript's records of steps the agent took: its model steps and its calls. What it read or was told, such as
   * that a background command ended, and an error it met are none.
   */
  readonly step: RecordRule;
  /** The field of a model step's transcript record that names the model that ran it. */
  readonly stepModelField: string;
  /** What the agent's error holds when its account has no quota left: such a run says nothing of seatd. */
  readonly outOfQuota: string;
  readonly backgroundCommand: string;
  readonly backgroundMs: number;
  /**
   * A command that does not end while a check runs, for `{endless}` in a prompt: only the person's choice ends it, or
   * the check's own stop once it is done watching. It holds none of the other commands' words, so a look at the run's
   * processes for one never counts the other.
   */
  readonly endlessCommand: string;
  readonly times: CheckTimes;
  readonly bounds: CheckBounds;
  readonly next: CheckMessage;
  readonly steer: CheckMessage;
  /** A message that asks the agent to run a command holding its marker, so the times it was run can be counted. */
  readonly act: CheckMessage;
  readonly scenarios: Readonly<Record<ScenarioName, ScenarioWords>>;
}

export type {
  AgentCheck,
  Anchor,
  CheckBounds,
  CheckMessage,
  CheckTimes,
  RecordRule,
  ScenarioName,
  ScenarioWords,
};
