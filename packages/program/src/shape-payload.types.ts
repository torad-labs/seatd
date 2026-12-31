import type { SandboxConfig } from "./agent-prompts.policy.ts";
import type {
  BindingRule,
  Endpoint,
  EndpointCapability,
  RealmPolicy,
  ServiceCapability,
  StdioMapping,
} from "./capability-data.types.ts";
import type { FieldSchema, SchemaRegistry, Shape } from "./field-schema.policy.ts";
import type { NativeOperation } from "./native-outcomes.policy.ts";
import type { ActionRetrySpec } from "./program-data.types.ts";
import type { CleanupIntent, RequestIntent, RequestOptions } from "./program-intents.types.ts";

interface Port<T = unknown> {
  readonly name: string;
  readonly schema: Shape;
  readonly payload?: T;
  readonly owner?: string;
}

type EventRef = string | Port;

interface Operation extends NativeOperation {
  readonly stdio?: StdioMapping;
  readonly input: Shape;
  readonly retry?: ActionRetrySpec;
}

type Operations = Readonly<Record<string, Operation>>;

type Input<S extends Shape> = {
  [K in keyof S]: S[K] extends "string"
    ? string
    : S[K] extends "number"
      ? number
      : S[K] extends "boolean"
        ? boolean
        : unknown;
};

type CleanupCallOptions = Pick<CleanupIntent, "reads" | "lateReads">;

interface Action<T = never, Owner extends string | undefined = string> {
  (input: T, options?: RequestOptions): RequestIntent;
  (input: Partial<T>, options: CleanupCallOptions): CleanupIntent;
  readonly key: string;
  readonly owner: Owner;
  readonly input: Shape;
}

type Actions<A extends Operations> = {
  [K in keyof A]: Action<string extends keyof A ? never : Input<A[K]["input"]>>;
};

interface Launch {
  readonly cmd?: string | readonly string[];
  readonly cwd?: string;
  readonly io?: "stdio" | "jsonl" | "pty" | "agent";
  readonly workspace?: "isolated" | "shared";
  readonly mode?: "exclusive" | "partitioned";
  readonly sandbox?: SandboxConfig;
  readonly adapter?: string;
  readonly cleanupMs?: number;
  readonly catalog?: Endpoint["catalog"];
  readonly dependsOn?: readonly string[];
  readonly signals?: readonly BindingRule[];
  readonly realmPolicy?: RealmPolicy;
}

interface Binding<A extends Operations = Operations> {
  readonly id: string;
  readonly actions: Actions<A>;
  readonly ports?: Readonly<Record<string, Port>>;
  readonly declaration: EndpointCapability | ServiceCapability;
  readonly operations: A;
  readonly schemas?: SchemaRegistry;
}

type Connected<A extends Operations> = Binding<A> & { readonly ports: Readonly<Record<string, Port>> };

type FieldPayload<F extends FieldSchema> = F extends "string"
  ? string
  : F extends "number"
    ? number
    : F extends "boolean"
      ? boolean
      : F extends "null"
        ? null
        : F extends { readonly kind: "literal"; readonly value: infer V }
          ? V
          : F extends { readonly kind: "array"; readonly element: infer E extends FieldSchema }
            ? readonly FieldPayload<E>[]
            : F extends { readonly kind: "nullable"; readonly of: infer Inner extends FieldSchema }
              ? FieldPayload<Inner> | null | undefined
              : F extends {
                    readonly kind: "union";
                    readonly variants: readonly (infer V extends FieldSchema)[];
                  }
                ? FieldPayload<V>
                : F extends {
                      readonly kind: "object";
                      readonly properties: infer P extends Readonly<Record<string, FieldSchema>>;
                    }
                  ? { readonly [K in keyof P]: FieldPayload<P[K]> }
                  : unknown;

type ShapePayload<S extends Shape> = {
  readonly [K in keyof S]: FieldPayload<S[K]>;
};

type OutcomeShapeOf<A extends Operations, E extends string> = {
  [K in keyof A]: E extends keyof A[K]["outcomes"] ? A[K]["outcomes"][E] : never;
}[keyof A];

type AllOutcomeNames<A extends Operations> = {
  [K in keyof A]: keyof A[K]["outcomes"] & string;
}[keyof A];

type TypedPorts<A extends Operations> = Readonly<Record<string, Port>> & {
  readonly [K in keyof A]: Port<ShapePayload<A[K]["input"]>>;
} & {
  readonly [E in AllOutcomeNames<A>]: Port<ShapePayload<OutcomeShapeOf<A, E>>>;
};

type AgentBinding<A extends Operations> = Binding<A> & { readonly ports: TypedPorts<A> };

export type {
  Action,
  Actions,
  AgentBinding,
  Binding,
  CleanupCallOptions,
  Connected,
  EventRef,
  FieldPayload,
  Input,
  Launch,
  Operation,
  Operations,
  Port,
  ShapePayload,
  TypedPorts,
};
