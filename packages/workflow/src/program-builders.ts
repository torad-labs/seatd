import type { Expr } from "./expr.policy.ts";
import type {
  AttachIntent,
  AwakeableIntent,
  AwakeableOptions,
  BinaryChoice,
  CleanupIntent,
  Controller,
  ControllerIntent,
  EmitIntent,
  EmitOptions,
  Exit,
  GuardedBranch,
  MatchIntent,
  MenuChoice,
  MenuChoiceOptions,
  RequestIntent,
  RequestOptions,
  StopIntent,
} from "./program-intents.types.ts";

interface Handles {
  request(action: string, reads: RequestIntent["reads"], options?: RequestOptions): RequestIntent;
  emit(port: string, options?: EmitOptions): EmitIntent;
  stop(disposition: StopIntent["disposition"], evidence?: Expr): StopIntent;
  awakeable(port: string, options: AwakeableOptions): AwakeableIntent;
  attach(port: string, reads?: Readonly<Record<string, string>>, options?: RequestOptions): AttachIntent;
  choose(field: string, alternatives: { yes: Exit; no: Exit }): BinaryChoice;
  chooseMenu(port: string, options: MenuChoiceOptions): MenuChoice;
  match(branches: readonly GuardedBranch[]): MatchIntent;
  onExit(action: string, options?: Omit<CleanupIntent, "action">): CleanupIntent;
}

const handles: Handles = {
  request(action: string, reads: RequestIntent["reads"], options?: RequestOptions): RequestIntent {
    return {
      kind: "request",
      action,
      reads,
      ...(options?.cap !== undefined && { cap: options.cap }),
      ...(options?.payload !== undefined && { payload: options.payload }),
      ...(options?.onExit !== undefined && { onExit: options.onExit }),
    };
  },
  emit(port: string, options?: EmitOptions): EmitIntent {
    return {
      kind: "emit",
      port,
      ...(options?.reads !== undefined && { reads: options.reads }),
      ...(options?.payload !== undefined && { payload: options.payload }),
      ...(options?.onExit !== undefined && { onExit: options.onExit }),
    };
  },
  stop(disposition: StopIntent["disposition"], evidence?: Expr): StopIntent {
    return { kind: "stop", disposition, ...(evidence !== undefined && { evidence }) };
  },
  awakeable(port: string, options: AwakeableOptions): AwakeableIntent {
    return {
      kind: "awakeable",
      port,
      deadlineMs: options.deadlineMs,
      onExpire: options.onExpire,
      ...(options.onExit !== undefined && { onExit: options.onExit }),
    };
  },
  attach(port: string, reads?: Readonly<Record<string, string>>, options?: RequestOptions): AttachIntent {
    return {
      kind: "attach",
      port,
      ...(reads !== undefined && { reads }),
      ...(options?.payload !== undefined && { payload: options.payload }),
      ...(options?.onExit !== undefined && { onExit: options.onExit }),
    };
  },
  choose(field: string, { yes, no }: { yes: Exit; no: Exit }): BinaryChoice {
    return { kind: "choose", field, yes, no };
  },
  chooseMenu(port: string, options: MenuChoiceOptions): MenuChoice {
    return {
      kind: "choose",
      port,
      context: options.context,
      options: options.options,
      ...(options.defaultOption !== undefined && { defaultOption: options.defaultOption }),
    };
  },
  match(branches: readonly GuardedBranch[]): MatchIntent {
    return { kind: "match", branches };
  },
  onExit(action: string, options?: Omit<CleanupIntent, "action">): CleanupIntent {
    return {
      action,
      ...(options?.cap !== undefined && { cap: options.cap }),
      ...(options?.reads !== undefined && { reads: options.reads }),
      ...(options?.payload !== undefined && { payload: options.payload }),
    };
  },
};

function buildController(
  signature: Omit<Controller, "intent">,
  handler: (constructors: Handles) => ControllerIntent,
): Controller {
  return { ...signature, intent: handler(handles) };
}

export type { Handles };
export { buildController };
