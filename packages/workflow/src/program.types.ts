type Scalar = boolean | string | number;
type Fields = Readonly<Record<string, Scalar>>;
type Shape = Readonly<Record<string, "boolean" | "string" | "number">>;
interface Effect {
  readonly input: Shape;
  readonly outcomes: Readonly<Record<string, Shape>>;
}
interface Contract {
  readonly scope: string;
  readonly limit: number;
  readonly effects: Readonly<Record<string, Effect>>;
  readonly proof: string;
}
interface RequestIntent {
  readonly kind: "request";
  readonly action: string;
  readonly reads: Readonly<Record<string, string>>;
}
interface StopIntent {
  readonly kind: "stop";
  readonly disposition: "success" | "failure";
}
type Exit = RequestIntent | StopIntent;
interface Choice {
  readonly kind: "choose";
  readonly field: string;
  readonly yes: Exit;
  readonly no: Exit;
}
interface Controller {
  readonly id: string;
  readonly when: string;
  readonly intent: Exit | Choice;
}
interface Reducer {
  readonly id: string;
  readonly when: string;
  readonly patch: Readonly<Record<string, string>>;
}
interface Source {
  readonly name: string;
  readonly initial: Fields;
  readonly rules: readonly Controller[];
  readonly reducers: readonly Reducer[];
}
interface Handles {
  request(action: string, reads: RequestIntent["reads"]): RequestIntent;
  stop(disposition: StopIntent["disposition"]): StopIntent;
  choose(field: string, alternatives: { yes: Exit; no: Exit }): Choice;
}

/** Run only while building. Handlers receive data constructors, never a dispatcher. */
function on(
  signature: Pick<Controller, "id" | "when">,
  handler: (handles: Handles) => Controller["intent"],
): Controller {
  const intent = handler({
    request(action: string, reads: RequestIntent["reads"]): RequestIntent {
      return { kind: "request", action, reads };
    },
    stop(disposition: StopIntent["disposition"]): StopIntent {
      return { kind: "stop", disposition };
    },
    choose(field: string, { yes, no }: { yes: Exit; no: Exit }): Choice {
      return { kind: "choose", field, yes, no };
    },
  });
  return { ...signature, intent };
}
function reduce(signature: Pick<Reducer, "id" | "when">, patch: Reducer["patch"]): Reducer {
  return { ...signature, patch };
}
function program(source: Source): Source {
  return source;
}
function spec(contract: Contract): Contract {
  return contract;
}

export type { Choice, Contract, Controller, Effect, Exit, Fields, Reducer, Scalar, Shape, Source };
export { on, program, reduce, spec };
