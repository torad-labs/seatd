import type { ModeRecord } from "./pipe-mode-record.policy.ts";
import type { Insertion } from "./pipe-relay.service.ts";
import type { StartAsk } from "./pipe-start-call.policy.ts";
import type { StartFollow } from "./pipe-start-follow.service.ts";
import type { StartIntent } from "./pipe-start-intent.policy.ts";
import type { IntentWriter } from "./pipe-start-intents.service.ts";

/* The start gate of a Desktop pipe seat's launcher (`pipe-start-gate.service.ts`): what it is given and keeps. */

interface StartGate {
  /** Asked of each line the program writes before Desktop reads it: true when the gate keeps it to answer or rewrite. */
  takeChildLine(line: string): boolean;
  /** Asked of each control line Desktop writes: true when the gate keeps it from the program for now. */
  tryInterceptStdin(line: string): boolean;
  bindInsert(insert: (line: string, isCurrent?: () => boolean) => Promise<Insertion>): void;
  /** A replacement program took over: the calls of the one before it are answered to no one. */
  onChildReplaced(): void;
  stop(): void;
}

interface StartGateOptions extends IntentWriter {
  readonly follow: StartFollow;
  /** The launcher answered one of the program's calls itself, so Desktop never heard of it. */
  onAnsweredHere(requestId: string): void;
  /** Whether the program still owes Desktop an answer under the request id of control `line`. */
  isAsked(line: string): boolean;
}

/** A call Desktop has not answered yet, what it asked, and the notice left for it. */
interface PendingStart {
  readonly ask: StartAsk;
  readonly intent: StartIntent;
  readonly notice: string | undefined;
  /** The id an offer's own card record is kept under, for as long as its call waits for the user. */
  readonly offerCard: string | undefined;
  readonly generation: number;
}

interface GateState {
  readonly options: StartGateOptions;
  readonly pending: Map<string, PendingStart>;
  /** The card each `dismiss_task` call names, by request id. */
  readonly dismissals: Map<string, string>;
  insertToChild: ((line: string, isCurrent?: () => boolean) => Promise<Insertion>) | undefined;
  /** What this session runs on now: its launch's, then whatever Desktop set since. */
  model: string | undefined;
  effort: string | undefined;
  /** What was asked of its permission mode and what became of it: a mode asked for is not a mode taken. */
  modes: ModeRecord;
  generation: number;
  isStopped: boolean;
}

export type { GateState, PendingStart, StartGate, StartGateOptions };
