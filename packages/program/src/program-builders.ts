import type { Expr } from "./expr.policy.ts";
import type { Shape } from "./field-schema.policy.ts";
import type {
  AttachIntent,
  AwakeableIntent,
  AwakeableOptions,
  BinaryChoice,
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
  RequestIntent,
  RequestOptions,
  StopIntent,
} from "./program-intents.types.ts";
import type { Action, Input } from "./shape-payload.types.ts";

interface ProgramAction<S extends Shape> extends Action<Input<S>, undefined> {
  from(reads: Readonly<Record<keyof S, string>>): RequestIntent;
}

function actionHandle<const S extends Shape, T extends { readonly isCallerAction?: true }>(
  key: string,
  input: S,
  ownership: T,
): ProgramAction<S> & T {
  const failDirect = (): never => {
    throw new Error("Compile action calls with buildProgram or use .from() for state reads");
  };
  const from = (reads: Readonly<Record<keyof S, string>>): RequestIntent =>
    Object.freeze({
      kind: "request" as const,
      action: key,
      ...(ownership.isCallerAction === true && { caller: true as const }),
      reads: Object.freeze({ ...reads }),
    });
  return Object.freeze(Object.assign(failDirect, ownership, { key, input, owner: undefined, from }));
}

/** The launch objective supplies the binding. Aliases must never replace the captured factory. */
function programAction<const S extends Shape>(key: string, input: S): ProgramAction<S> {
  return actionHandle(key, input, {});
}

/** A caller action cannot be rebound to a managed endpoint, even by a matching bare name. */
function callerAction<const S extends Shape>(
  key: string,
  input: S,
): ProgramAction<S> & { readonly isCallerAction: true } {
  return actionHandle(key, input, { isCallerAction: true });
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
  delay(delayMs: number, after: Exit, options?: DelayOptions): DelayIntent {
    return {
      kind: "awakeable",
      isTimer: true,
      port: "check.timer",
      deadlineMs: delayMs,
      onExpire: after,
      ...(options?.onExit !== undefined && { onExit: options.onExit }),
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
      ...(options?.lateReads !== undefined && { lateReads: options.lateReads }),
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

export type { ProgramAction };
export { buildController, callerAction, programAction };
