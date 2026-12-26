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
interface Duty {
  readonly id: string;
  readonly action: string;
  readonly after: readonly string[];
}

interface EvidencePort {
  readonly id: string;
  readonly producer: string;
  readonly generation: number;
  readonly after: readonly string[];
  readonly anyOf?: readonly string[];
}

interface Criterion {
  readonly fields: readonly string[];
  readonly limit: number;
}

interface EndpointTemplate {
  readonly id: string;
  readonly cwd: string;
  readonly workspace: "shared" | "isolated";
  readonly argv: readonly string[];
  readonly adapter: string;
}

interface EndpointCatalog {
  readonly adapter: string;
  readonly revision: string;
}

interface Endpoint {
  readonly confinement?: {
    readonly provider: "wasm-v1";
    readonly hex: string;
    readonly digest: string;
  };
  readonly template: EndpointTemplate;
  readonly catalog: EndpointCatalog;
  readonly actions: readonly string[];
  readonly cleanupMs: number;
}

interface ExtensionPort {
  readonly id: string;
  readonly child: CheckObjective;
  readonly actions: readonly string[];
  readonly successor?: string;
  readonly reserveMs: number;
}

interface Extension {
  readonly maxProposals: number;
  readonly maxActions: number;
  readonly maxChildren: number;
  readonly maxDepth: number;
  readonly ports: readonly ExtensionPort[];
}

interface Policy {
  readonly rule: string;
  readonly role: string;
  readonly checkpoint: string;
  readonly visible: readonly string[];
  readonly limit: number;
  readonly mode: "control" | "shadow";
}

interface Route {
  readonly action: string;
  readonly redirect?: string;
  readonly forbid?: true;
}

/** The launchers' contract, supplied independently of the program being checked. */
interface CheckObjective {
  readonly policy?: Policy;
  readonly routes?: readonly Route[];
  readonly extension?: Extension;
  readonly endpoint?: Endpoint;
  readonly contract?: Contract;
  readonly criterion?: Criterion;
  readonly requires?: readonly EvidencePort[];
  readonly duties?: readonly Duty[];
  readonly action: string;
  readonly timeoutMs: number;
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
  readonly endpoint?: Endpoint;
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

const exits = {
  "check.passed": "success",
  "check.failed": "failure",
  "check.unknown": "uncertain",
  "check.expired": "expired",
} as const;
type Outcome = keyof typeof exits;
type EventName = "program.started" | Outcome;
interface Subscription {
  readonly id: string;
  readonly when: EventName;
  readonly intent: string;
}

interface ProgramData {
  readonly name: string;
  readonly subscriptions: Readonly<Record<string, string>>;
  readonly initial?: Fields;
  readonly reducers?: Readonly<Record<string, Reducer>>;
  readonly bank: Readonly<Record<string, Subscription | Controller>>;
  readonly objective: CheckObjective;
}

type ReactionPlan = ProgramData &
  (
    | { readonly version: 6; readonly endpoint: Endpoint }
    | { readonly version: 5; readonly endpoint?: Endpoint }
    | { readonly version: 2; readonly endpoint?: never }
    | { readonly version: 3; readonly endpoint: Endpoint }
    | {
        readonly version: 4;
        readonly endpoint: Endpoint;
        readonly objective: CheckObjective & { readonly extension: Extension };
      }
  );

export type {
  CheckObjective,
  Choice,
  Contract,
  Controller,
  Criterion,
  Duty,
  Effect,
  Endpoint,
  EndpointCatalog,
  EndpointTemplate,
  EventName,
  EvidencePort,
  Exit,
  Extension,
  ExtensionPort,
  Fields,
  Outcome,
  Policy,
  ProgramData,
  ReactionPlan,
  Reducer,
  Route,
  Scalar,
  Shape,
  Source,
  Subscription,
};

export { exits, on, program, reduce, spec };
