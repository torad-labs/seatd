type Scalar = boolean | string | number;
type StateValue = Scalar | null | readonly StateValue[] | { readonly [key: string]: StateValue };
type Fields = Readonly<Record<string, StateValue>>;

type Expr =
  | { readonly op: "lit"; readonly value: StateValue }
  | { readonly op: "state"; readonly path: readonly string[] }
  | { readonly op: "event"; readonly path: readonly string[] }
  | { readonly op: "var"; readonly name: string }
  | { readonly op: "get"; readonly target: Expr; readonly key: string | Expr }
  | { readonly op: "len"; readonly optional?: true; readonly target: Expr }
  | { readonly op: "trim" | "integer" | "json"; readonly optional?: true; readonly target: Expr }
  | {
      readonly op: "add" | "sub" | "mul" | "div" | "mod";
      readonly scalar?: true;
      readonly left: Expr;
      readonly right: Expr;
    }
  | {
      readonly op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte";
      readonly scalar?: true;
      readonly left: Expr;
      readonly right: Expr;
    }
  | { readonly op: "coalesce"; readonly left: Expr; readonly right: Expr }
  | { readonly op: "and" | "or"; readonly operands?: true; readonly args: readonly Expr[] }
  | { readonly op: "not"; readonly truthy?: true; readonly arg: Expr }
  | { readonly op: "if"; readonly cond: Expr; readonly whenTrue: Expr; readonly whenFalse: Expr }
  | { readonly op: "concat"; readonly left: Expr; readonly right: Expr }
  | { readonly op: "append"; readonly list: Expr; readonly value: Expr }
  | { readonly op: "includes"; readonly optional?: true; readonly list: Expr; readonly value: Expr }
  | {
      readonly op: "every" | "some" | "filter";
      readonly optional?: true;
      readonly list: Expr;
      readonly binding: string;
      readonly indexBinding?: string;
      readonly predicate: Expr;
    }
  | {
      readonly op: "map";
      readonly optional?: true;
      readonly list: Expr;
      readonly binding: string;
      readonly indexBinding?: string;
      readonly mapper: Expr;
    }
  | {
      readonly op: "slice";
      readonly optional?: true;
      readonly target: Expr;
      readonly start?: Expr;
      readonly end?: Expr;
    }
  | {
      readonly op: "split";
      readonly optional?: true;
      readonly target: Expr;
      readonly separator: Expr;
      readonly limit?: Expr;
    }
  | {
      readonly op: "join";
      readonly optional?: true;
      readonly list: Expr;
      readonly separator?: Expr;
    }
  | {
      readonly op: "startsWith" | "endsWith";
      readonly optional?: true;
      readonly target: Expr;
      readonly search: Expr;
      readonly position?: Expr;
    }
  | {
      readonly op: "replace";
      readonly optional?: true;
      readonly all?: true;
      readonly target: Expr;
      readonly search: Expr;
      readonly replacement: Expr;
    }
  | { readonly op: "object"; readonly fields: Readonly<Record<string, Expr>> }
  | { readonly op: "merge"; readonly objects: readonly Expr[] }
  | { readonly op: "entry"; readonly key: Expr; readonly value: Expr }
  | { readonly op: "array"; readonly elements: readonly Expr[] }
  | { readonly op: "spread"; readonly lists: readonly Expr[] };

interface EvalScope {
  readonly budget?: { remaining: number };
  readonly state: Fields;
  readonly event: Fields;
  readonly bindings?: Readonly<Record<string, StateValue>>;
}

interface IfOptions {
  readonly whenTrue: Expr;
  readonly whenFalse: Expr;
}

interface QuantifierOptions {
  readonly binding: string;
  readonly indexBinding?: string;
  readonly predicate: Expr;
}

interface MapExprOptions {
  readonly binding: string;
  readonly indexBinding?: string;
  readonly mapper: Expr;
}

interface SliceExprOptions {
  readonly start?: Expr;
  readonly end?: Expr;
}

interface ReplaceExprOptions {
  readonly search: Expr;
  readonly replacement: Expr;
  readonly isAll?: boolean;
}

export type {
  EvalScope,
  Expr,
  Fields,
  IfOptions,
  MapExprOptions,
  QuantifierOptions,
  ReplaceExprOptions,
  Scalar,
  SliceExprOptions,
  StateValue,
};
