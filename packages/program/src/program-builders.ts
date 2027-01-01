import {
  type AuthoredRule,
  assemble,
  type Context,
  controller,
  type Definition,
  type MonitorDefinition,
  monitorState,
  type Signature,
} from "./authoring.ts";
import { eventName, type Port } from "./bindings.ts";
import type { Expr, Fields } from "./expr.policy.ts";
import type { Shape } from "./field-schema.policy.ts";
import type { Contract, Source, SpecMonitor } from "./program-data.types.ts";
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
  Reducer,
  RequestIntent,
  RequestOptions,
  StopIntent,
} from "./program-intents.types.ts";
import type { Action, Input } from "./shape-payload.types.ts";

// Only the authoring bundle sets this marker. An indirect call must not run
// an unchecked constructor callback that the static lowering pass never saw.
declare const programCheckedHandlerTag: string | undefined;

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

function isAuthored(
  signature: Signature<unknown> | Omit<Controller, "intent">,
): signature is Signature<unknown> {
  return signature.requests?.every((request) => typeof request !== "string") ?? true;
}

function isConstructorRule(
  args: readonly [Signature<unknown> | Omit<Controller, "intent">, unknown],
): args is [Omit<Controller, "intent">, (constructors: Handles) => ControllerIntent] {
  const [signature, handler] = args;
  return (
    typeof handler === "function" && typeof signature.when === "string" && typeof signature.id === "string"
  );
}

function on(
  signature: Omit<Controller, "intent">,
  handler: (constructors: Handles) => ControllerIntent,
): Controller;
function on<T = Fields, S extends Fields = Fields>(
  signature: Signature<T>,
  handler: (event: T, ctx: Context<S>) => ControllerIntent,
): AuthoredRule;
function on(
  ...args: [
    Signature<unknown> | Omit<Controller, "intent">,
    ((event: never, ctx: Context) => ControllerIntent) | ControllerIntent,
  ]
): Controller {
  if (isConstructorRule(args)) {
    if (typeof programCheckedHandlerTag === "string" && !Object.hasOwn(args[1], programCheckedHandlerTag)) {
      throw new Error("Unchecked program handler: use a statically resolved on() declaration");
    }
    return buildController(args[0], args[1]);
  }
  const [signature, handler] = args;
  if (typeof handler === "function" || !isAuthored(signature)) {
    throw new Error("Compile typed handlers with buildProgram");
  }
  return controller(signature, handler);
}

function reduce<T = Fields, S = Readonly<Record<string, number>>>(
  when: string | Port<T>,
  handler: (state: S, event: T) => Fields,
): Reducer;
function reduce(
  signature: Pick<Reducer, "id" | "when">,
  patch: Reducer["patch"],
  options?: { readonly compute?: Readonly<Record<string, Expr>> },
): Reducer;
function reduce(
  signature: Pick<Reducer, "id" | "when"> | string | Port,
  patch: Reducer["patch"] | ((state: never, event: never) => Fields),
  options?: { readonly compute?: Readonly<Record<string, Expr>> },
): Reducer {
  if (typeof patch === "function") {
    throw new Error("Compile typed reducers with buildProgram");
  }
  if (typeof signature === "string" || "name" in signature) {
    const when = eventName(signature);
    return { id: `reduce.${when}`, when, patch: {}, ...options };
  }
  return { ...signature, patch, ...options };
}

function program(source: Definition): Source {
  return assemble(source);
}

function spec(contract: Contract): Contract;
function spec(name: string, definition: MonitorDefinition): SpecMonitor;
function spec(contractOrName: Contract | string, definition?: MonitorDefinition): Contract | SpecMonitor {
  if (typeof contractOrName !== "string") {
    return contractOrName;
  }
  if (!definition) {
    throw new Error("Expected monitor definition");
  }
  return {
    name: contractOrName,
    ...definition,
    observes: definition.observes.map(eventName),
    states: Object.fromEntries(
      Object.entries(definition.states).map(([key, state]) => [key, monitorState(state)]),
    ),
  };
}

export type { ProgramAction };
export { buildController, callerAction, on, program, programAction, reduce, spec };
