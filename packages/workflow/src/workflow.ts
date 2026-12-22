import type {
  AgentOptions,
  CallOptions,
  Condition,
  Duration,
  Fragment,
  Graph,
  Human,
  Implementation,
  Link,
  NamedStep,
  Next,
  ParallelOptions,
  Predicate,
  Producer,
  RepeatOptions,
  Session,
  SourcePlan,
  WaitOptions,
  WorkflowOptions,
} from "./author.types.ts";
import {
  agentStep,
  bind,
  call,
  edges,
  fresh,
  observation,
  predicate,
  producer,
  register,
  remember,
  sequence,
  stop,
  waiting,
  wire,
} from "./graph.policy.ts";
import type { ActivityEffect, ResultSchema, SessionTemplate, WorkflowRead } from "./plan.types.ts";

const BASE = { result: {}, reads: [], requires: [] } as const;
function session(name: string, template: SessionTemplate): Session {
  return { name, template };
}

/** A named ESM export relative to the workflow entry point. The compiler bundles its transitive imports. */
function implementation(file: string, entry: string): Implementation {
  return { file, entry };
}

const observe: typeof observation = observation;
function pipeFacts(step: NamedStep): WorkflowRead {
  return { node: step.id, field: "$pipeFacts" };
}

function agent<const R extends ResultSchema>(id: string, options: AgentOptions<R>): Producer<R> {
  return agentStep(id, options);
}

function human<const R extends ResultSchema>(
  id: string,
  options: WaitOptions<R> & { readonly role: string; readonly protects?: readonly WorkflowRead[] },
): Human<R> {
  const protects = options.protects?.map(wire) ?? [];
  const isGate = protects.length > 0;
  let result: ResultSchema = options.result ?? {};
  let labels = ["accepted"];
  if (isGate) {
    result = { ...result, approved: "boolean" };
    labels = ["approved", "rejected"];
  }
  const task = producer(id, options.result, (graph, next) =>
    register(graph, id, {
      kind: "human",
      ...waiting(options, options.deadline),
      role: options.role,
      protects,
      result,
      edges: edges(labels, next),
    }),
  );
  return { ...task, receipt: id, passed: task.outcome.is("approved") };
}

function activity<const R extends ResultSchema, const O extends string = "accepted">(
  id: string,
  options: CallOptions<R, O> & { readonly deadline: Duration; readonly effect?: ActivityEffect },
): Producer<R, O> {
  return call(id, "activity", options);
}

function decision<const R extends ResultSchema, const O extends string>(
  id: string,
  options: CallOptions<R, O> & { readonly outcomes: readonly O[] },
): Producer<R, O> {
  return call(id, "decision", options);
}

function flow(...steps: readonly Fragment[]): Fragment {
  return sequence(...steps);
}

function bypass(): Fragment {
  return { emit: (_graph: Graph, next: Next): Link => next() };
}

function end(): Fragment {
  return stop("end");
}

function abort(reason?: string): Fragment {
  return stop("abort", reason);
}

function not(condition: Condition): Predicate {
  const check = predicate(condition);
  return { ...check, isNegated: !check.isNegated };
}

function branch(condition: Condition, paths: { readonly yes: Fragment; readonly no: Fragment }): Fragment {
  const { read, equals, isNegated } = predicate(condition);
  return {
    emit(graph: Graph, next: Next): Link {
      return register(graph, `branch-${fresh(graph)}`, {
        ...BASE,
        kind: "branch",
        reads: [wire(read)],
        equals,
        isNegated,
        edges: [
          { outcome: "yes", ...paths.yes.emit(graph, next) },
          { outcome: "no", ...paths.no.emit(graph, next) },
        ],
      });
    },
  };
}

function back(to: NamedStep, options: RepeatOptions): Fragment {
  return {
    emit(graph: Graph, next: Next): Link {
      const exhaustion = options.exhausted.emit(graph, next);
      if (exhaustion.max !== undefined) {
        throw new Error("Exhaustion needs a recovery step, not another back edge");
      }
      return { target: to.entry ?? to.id, max: options.max, exhausted: exhaustion.target };
    },
  };
}

function loop(
  body: readonly [NamedStep, ...Fragment[]],
  options: RepeatOptions & { readonly until: Condition },
): Fragment {
  let no = options.exhausted;
  if (options.max !== 1) {
    no = back(body[0], { ...options, max: options.max - 1 });
  }
  return sequence(...body, branch(options.until, { yes: bypass(), no }));
}

function decide(options: {
  readonly id?: string;
  readonly deadline: Duration;
  readonly pool?: readonly Session[];
  readonly attempts?: number;
  readonly answers?: Readonly<Record<string, Fragment>>;
  readonly reads?: readonly WorkflowRead[];
}): Fragment {
  return {
    emit(graph: Graph, next: Next): Link {
      const answers = options.answers ?? { continue: bypass(), abort: abort() };
      return register(graph, options.id ?? `decide-${fresh(graph)}`, {
        ...waiting(options, options.deadline),
        kind: "decide",
        pool: options.pool?.map((seat) => bind(graph, seat)) ?? [],
        result: {},
        outcomes: Object.keys(answers),
        edges: Object.entries(answers).map(([outcome, path]) => ({ outcome, ...path.emit(graph, next) })),
      });
    },
  };
}

function arm(prefix: Fragment, member: NamedStep): NamedStep {
  return { id: member.id, ...sequence(prefix, member) };
}

const PANEL = { hasBlockingFindings: "boolean" } as const;

function fork(
  graph: Graph,
  next: Next,
  spec: { id: string; members: readonly NamedStep[]; options: ParallelOptions },
): Link {
  const { id, members, options } = spec;
  const branches = members.map((member) => ({
    outcome: member.id,
    ...member.emit(graph, () => ({ target: id })),
  }));
  const recovery = remember(() => abort("join failed").emit(graph, next));
  const failure = (path?: Fragment): Link => path?.emit(graph, next) ?? recovery();
  let result: ResultSchema = {};
  if (members.every((member) => graph.nodes.get(member.id)?.result.hasBlockingFindings === "boolean")) {
    result = PANEL;
  }
  register(graph, id, {
    kind: "join",
    ...waiting({}, options.deadline),
    mode: options.mode ?? "all",
    members: members.map((member) => member.id),
    result,
    edges: [
      { outcome: "accepted", ...next() },
      { outcome: "resolved", ...(options.resolved?.emit(graph, next) ?? next()) },
      { outcome: "failed", ...failure(options.failed) },
      { outcome: "cancelled", ...failure(options.cancelled) },
      { outcome: "replaced", ...failure(options.replaced) },
    ],
  });
  return register(graph, `fork-${id}`, { ...BASE, kind: "fork", join: id, edges: branches });
}

function parallel(
  id: string,
  members: readonly NamedStep[],
  options: ParallelOptions,
): Producer<typeof PANEL> {
  const panel = producer(id, PANEL, (graph, next) => fork(graph, next, { id, members, options }));
  return { ...panel, entry: `fork-${id}` };
}

function grouped(mode: "all" | "any", members: readonly NamedStep[]): Fragment {
  return {
    emit(graph: Graph, next: Next): Link {
      return fork(graph, next, { id: `join-${fresh(graph)}`, members, options: { deadline: "24h", mode } });
    },
  };
}

function all(...members: readonly NamedStep[]): Fragment {
  return grouped("all", members);
}

function any(...members: readonly NamedStep[]): Fragment {
  return grouped("any", members);
}

function workflow(name: string, body: Fragment, options: WorkflowOptions = {}): SourcePlan {
  const graph: Graph = { nodes: new Map(), sessions: new Map(), serial: 0 };
  const first = body.emit(
    graph,
    remember(() =>
      end().emit(graph, () => {
        throw new Error("No successor after end");
      }),
    ),
  );
  if (first.max !== undefined) {
    throw new Error("A workflow cannot start with back()");
  }
  return {
    version: 1,
    name,
    ...(options.group !== undefined && { group: options.group }),
    start: first.target,
    nodes: Object.fromEntries(graph.nodes),
    ...(options.resolver !== undefined && {
      resolver: { ...options.resolver, pool: options.resolver.pool.map((seat) => bind(graph, seat)) },
    }),
    sessions: Object.fromEntries(graph.sessions),
    cases: options.cases ?? [],
    ...(options.translator !== undefined && { translator: options.translator }),
    ...(options.migrations !== undefined && { migrations: options.migrations }),
  };
}

export {
  abort,
  activity,
  agent,
  all,
  any,
  arm,
  back,
  branch,
  bypass as skip,
  decide,
  decision,
  end,
  flow,
  human,
  implementation,
  loop,
  not,
  observe,
  parallel,
  pipeFacts,
  session,
  workflow,
};
