import type { AttachAck, SubscribeAck } from "./messages.types.ts";
import type { DeclareResult, RecoverResult, StartResult, UndeclareResult } from "./verb-results-lifecycle.ts";
import type { DeliveryStatusResult, SendMessageResult } from "./verb-results-messaging.ts";
import type { AliveResult, ListResult, QuiesceResult } from "./verb-results-roster.ts";
import type {
  EmptyResult,
  KillResult,
  ReadScreenResult,
  ResizeResult,
  SubmitResult,
} from "./verb-results-seat-input.ts";
import type { AttachTokenMintResult, IdentifyResult } from "./verb-results-session.ts";
import type { SpawnResult } from "./verb-results-spawn.ts";
import type { StatusResult } from "./verb-results-status.ts";
import type { DeclareArguments, ResumeArguments, StartArguments } from "./verbs-lifecycle.ts";
import type { DeliveryStatusArguments, SendMessageArguments } from "./verbs-messaging.ts";
import type {
  KillArguments,
  ReadScreenArguments,
  ResizeArguments,
  SignalArguments,
  SubmitArguments,
  WriteArguments,
} from "./verbs-seat-input.ts";
import type { NoArguments, SeatArguments } from "./verbs-seat-or-nothing.ts";
import type { ATTACH_TOKEN_MINT, IdentifyArguments } from "./verbs-session.ts";
import type { SpawnArguments } from "./verbs-spawn-labels.ts";
import type { AttachArguments, SubscribeArguments } from "./verbs-streams.ts";

/**
 * A verb's parsed arguments, the result a caller reads, and whether its answer waits, as the table's type names
 * them. A waiting verb's line says `true`, and its row in the table must say `waits: true` to match.
 */
export interface VerbShape<Arguments, Result, Waits extends boolean = false> {
  readonly args: Arguments;
  readonly result: Result;
  readonly waits: Waits;
}

/**
 * Each verb's arguments and result, one line a verb, in the order of the protocol's one table
 * (`verbs.ts`). Its keys are the verb set. A verb whose own file holds its spec writes its line there,
 * merged into this interface, as `verb-whoami.ts` does, so a verb added or changed in its file takes no
 * line here (04-dependency-injection.md, Blocks).
 */
export interface VerbShapes {
  readonly spawn: VerbShape<SpawnArguments, SpawnResult>;
  readonly write: VerbShape<WriteArguments, EmptyResult>;
  readonly submit: VerbShape<SubmitArguments, SubmitResult>;
  readonly readScreen: VerbShape<ReadScreenArguments, ReadScreenResult>;
  readonly resize: VerbShape<ResizeArguments, ResizeResult>;
  readonly signal: VerbShape<SignalArguments, EmptyResult>;
  readonly kill: VerbShape<KillArguments, KillResult>;
  readonly attach: VerbShape<AttachArguments, AttachAck>;
  readonly subscribe: VerbShape<SubscribeArguments, SubscribeAck>;
  readonly list: VerbShape<NoArguments, ListResult>;
  readonly alive: VerbShape<SeatArguments, AliveResult>;
  readonly quiesce: VerbShape<NoArguments, QuiesceResult>;
  readonly [ATTACH_TOKEN_MINT]: VerbShape<SeatArguments, AttachTokenMintResult>;
  readonly declare: VerbShape<DeclareArguments, DeclareResult>;
  readonly undeclare: VerbShape<SeatArguments, UndeclareResult>;
  readonly start: VerbShape<StartArguments, StartResult>;
  readonly stop: VerbShape<SeatArguments, KillResult>;
  readonly resume: VerbShape<ResumeArguments, StartResult>;
  readonly restart: VerbShape<ResumeArguments, StartResult>;
  readonly recover: VerbShape<NoArguments, RecoverResult>;
  readonly sendMessage: VerbShape<SendMessageArguments, SendMessageResult>;
  readonly deliveryStatus: VerbShape<DeliveryStatusArguments, DeliveryStatusResult, true>;
  readonly status: VerbShape<SeatArguments, StatusResult>;
  readonly identify: VerbShape<IdentifyArguments, IdentifyResult>;
}

export type VerbName = keyof VerbShapes;

/** Each verb's parsed arguments, as its line in `VerbShapes` names them. */
export type VerbArgumentMap = { readonly [Name in VerbName]: VerbShapes[Name]["args"] };

/** Each verb's result, as its line in `VerbShapes` names it. */
export type VerbResultMap = { readonly [Name in VerbName]: VerbShapes[Name]["result"] };

/** Whether each verb's answer waits, as its line in `VerbShapes` says and its row in the table repeats. */
export type VerbWaitsMap = { readonly [Name in VerbName]: VerbShapes[Name]["waits"] };

/**
 * The verbs whose answer waits, as their rows in the table say. The daemon ends such a wait when the connection
 * it answers drops.
 */
export type WaitingVerbName = {
  readonly [Name in VerbName]: VerbWaitsMap[Name] extends true ? Name : never;
}[VerbName];
