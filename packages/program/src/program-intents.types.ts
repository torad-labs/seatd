import type { Expr } from "./expr.policy.ts";

interface CleanupIntent {
  readonly action: string;
  readonly cap?: string;
  readonly reads?: Readonly<Record<string, string>>;
  /** Resolved at the first drain claim, overriding captured reads and payload fields. */
  readonly lateReads?: Readonly<Record<string, string>>;
  readonly payload?: Readonly<Record<string, Expr>>;
}

interface RequestIntent {
  readonly caller?: true;
  readonly kind: "request";
  readonly reply?: { readonly field: string; readonly accepted: string; readonly wake: AwakeableIntent };
  readonly action: string;
  readonly reads: Readonly<Record<string, string>>;
  readonly cap?: string;
  readonly payload?: Readonly<Record<string, Expr>>;
  readonly onExit?: readonly CleanupIntent[];
}

interface EmitIntent {
  readonly kind: "emit";
  readonly port: string;
  readonly reads?: Readonly<Record<string, string>>;
  readonly payload?: Readonly<Record<string, Expr>>;
  readonly onExit?: readonly CleanupIntent[];
}

interface StopIntent {
  readonly kind: "stop";
  readonly label?: string;
  readonly disposition: "success" | "failure" | "exhausted" | "graduated";
  readonly evidence?: Expr;
}

interface AwakeableIntent {
  readonly kind: "awakeable";
  readonly isTimer?: true;
  readonly port: string;
  readonly deadlineMs: number;
  readonly onExpire: Exit;
  readonly onExit?: readonly CleanupIntent[];
}

type DelayIntent = AwakeableIntent & { readonly isTimer: true };

interface AttachIntent {
  readonly kind: "attach";
  readonly port: string;
  readonly reads?: Readonly<Record<string, string>>;
  readonly payload?: Readonly<Record<string, Expr>>;
  readonly onExit?: readonly CleanupIntent[];
}

interface GuardedBranch {
  readonly guard?: Expr;
  readonly intent: Exit | Choice;
}

interface MatchIntent {
  readonly kind: "match";
  readonly branches: readonly GuardedBranch[];
}

type Exit = RequestIntent | EmitIntent | StopIntent | AwakeableIntent | AttachIntent;

interface BinaryChoice {
  readonly kind: "choose";
  readonly field: string;
  readonly yes: Exit;
  readonly no: Exit;
}

interface MenuChoice {
  readonly fromView?: true;
  readonly kind: "choose";
  readonly port: string;
  readonly context: readonly string[];
  readonly options: Readonly<Record<string, Exit>>;
  readonly defaultOption?: string;
}

type Choice = BinaryChoice | MenuChoice;
type ControllerIntent = Exit | Choice | MatchIntent;

interface Controller {
  readonly id: string;
  readonly when: string;
  readonly reads?: readonly string[];
  readonly emits?: readonly string[];
  readonly requests?: readonly string[];
  readonly chooses?: readonly string[];
  readonly wakes?: readonly string[];
  readonly attaches?: readonly string[];
  readonly stops?: readonly string[];
  readonly intent: ControllerIntent;
}

interface Reducer {
  readonly id: string;
  readonly when: string;
  readonly patch: Readonly<Record<string, string>>;
  readonly compute?: Readonly<Record<string, Expr>>;
}

interface RequestOptions {
  readonly cap?: string;
  readonly payload?: Readonly<Record<string, Expr>>;
  readonly onExit?: readonly CleanupIntent[];
}

interface EmitOptions {
  readonly reads?: Readonly<Record<string, string>>;
  readonly payload?: Readonly<Record<string, Expr>>;
  readonly onExit?: readonly CleanupIntent[];
}

interface AwakeableOptions {
  readonly deadlineMs: number;
  readonly onExpire: Exit;
  readonly onExit?: readonly CleanupIntent[];
}

interface DelayOptions {
  readonly onExit?: readonly CleanupIntent[];
}

interface MenuChoiceOptions {
  readonly context: readonly string[];
  readonly options: Readonly<Record<string, Exit>>;
  readonly defaultOption?: string;
}

interface Handles {
  request(action: string, reads: RequestIntent["reads"], options?: RequestOptions): RequestIntent;
  emit(port: string, options?: EmitOptions): EmitIntent;
  stop(disposition: StopIntent["disposition"], evidence?: Expr): StopIntent;
  awakeable(port: string, options: AwakeableOptions): AwakeableIntent;
  delay(delayMs: number, after: Exit, options?: DelayOptions): DelayIntent;
  attach(port: string, reads?: Readonly<Record<string, string>>, options?: RequestOptions): AttachIntent;
  choose(field: string, alternatives: { yes: Exit; no: Exit }): BinaryChoice;
  chooseMenu(port: string, options: MenuChoiceOptions): MenuChoice;
  match(branches: readonly GuardedBranch[]): MatchIntent;
  onExit(action: string, options?: Omit<CleanupIntent, "action">): CleanupIntent;
}

export type {
  AttachIntent,
  AwakeableIntent,
  AwakeableOptions,
  BinaryChoice,
  Choice,
  CleanupIntent,
  Controller,
  ControllerIntent,
  DelayIntent,
  DelayOptions,
  EmitIntent,
  EmitOptions,
  Exit,
  GuardedBranch,
  Handles,
  MatchIntent,
  MenuChoice,
  MenuChoiceOptions,
  Reducer,
  RequestIntent,
  RequestOptions,
  StopIntent,
};
