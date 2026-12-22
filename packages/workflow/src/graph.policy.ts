import type {
  AgentOptions,
  CallOptions,
  Condition,
  Delays,
  Duration,
  Fields,
  Fragment,
  Graph,
  Inputs,
  Link,
  Next,
  Predicate,
  Producer,
  ReadRef,
  Session,
  SourceNode,
} from "./author.types.ts";
import type {
  ActivityEffect,
  CallNode,
  Json,
  ResultSchema,
  WorkflowEdge,
  WorkflowRead,
} from "./plan.types.ts";

function fresh(graph: Graph): number {
  graph.serial += 1;
  return graph.serial;
}

const SCALE = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const DURATION = /^(?<value>\d+)(?<unit>ms|s|m|h|d)$/u;

function milliseconds(duration: Duration): number {
  if (typeof duration === "number") {
    return duration;
  }
  const match = DURATION.exec(duration);
  const scale = Object.entries(SCALE).find(([unit]) => unit === match?.groups?.unit)?.[1];
  if (match === null || scale === undefined) {
    throw new Error(`Invalid duration: ${duration}`);
  }
  return Number(match.groups?.value) * scale;
}

function remember(build: Next): Next {
  let result: Link | undefined;
  return () => {
    result ??= build();
    return result;
  };
}

function register(graph: Graph, id: string, node: SourceNode): Link {
  if (graph.nodes.has(id)) {
    throw new Error(`Duplicate workflow node: ${id}`);
  }
  graph.nodes.set(id, node);
  return { target: id };
}

function bind(graph: Graph, seat: Session): string {
  const old = graph.sessions.get(seat.name);
  if (old !== undefined && old !== seat.template) {
    throw new Error(`Conflicting session templates: ${seat.name}`);
  }
  graph.sessions.set(seat.name, seat.template);
  return seat.name;
}

function wire(read: WorkflowRead): WorkflowRead {
  const { node, field, fallback } = read;
  if (fallback === undefined) {
    return { node, field };
  }
  return { node, field, fallback };
}

function reference(node: string, field: string): ReadRef {
  return { node, field, or: (fallback: Json): WorkflowRead => ({ node, field, fallback }) };
}

function hasFields<R extends ResultSchema>(read: ReadRef, result: R | undefined): read is Fields<R> {
  return Object.keys(result ?? {}).every((name) => Object.hasOwn(read, name));
}

function producer<R extends ResultSchema>(
  id: string,
  result: R | undefined,
  emit: Fragment["emit"],
): Producer<R> {
  const output = reference(id, "$");
  for (const key of Object.keys(result ?? {})) {
    if (Object.hasOwn(output, key)) {
      throw new Error(`Reserved output field: ${key}`);
    }
    Object.defineProperty(output, key, { value: reference(id, key) });
  }
  if (!hasFields(output, result)) {
    throw new Error(`Invalid output schema: ${id}`);
  }
  const outcome = {
    is: (equals: string): Predicate => ({ read: reference(id, "$outcome"), equals, isNegated: false }),
  };
  return { id, output, outcome, emit };
}

function waiting(options: Inputs, duration: Duration): Delays {
  return {
    deadlineMs: milliseconds(duration),
    attempts: options.attempts ?? 1,
    reads: options.reads?.map(wire) ?? [],
    requires: options.requires ?? [],
  };
}

function edges(labels: readonly string[], next: Next): WorkflowEdge[] {
  return labels.map((outcome) => ({ outcome, ...next() }));
}

function call<R extends ResultSchema, O extends string>(
  id: string,
  kind: CallNode["kind"],
  options: CallOptions<R, O> & { readonly effect?: ActivityEffect },
): Producer<R, O> {
  const outcomes = options.outcomes ?? ["accepted"];
  return producer(id, options.result, (graph, next) =>
    register(graph, id, {
      kind,
      ...waiting(options, options.deadline ?? "30s"),
      ...(options.recovery !== undefined && { recovery: options.recovery }),
      ...(kind === "activity" && { effect: options.effect ?? "reconcile" }),
      ...(options.diagnostic !== undefined && { diagnostic: options.diagnostic }),
      result: options.result ?? {},
      run: options.run,
      outcomes,
      edges: edges(outcomes, next),
    }),
  );
}

function predicate(condition: Condition): Predicate {
  if ("read" in condition) {
    return condition;
  }
  return { read: condition, equals: true, isNegated: false };
}

function sequence(...steps: readonly Fragment[]): Fragment {
  return {
    emit(graph: Graph, next: Next): Link {
      return steps.reduceRight<Next>((after, step) => remember(() => step.emit(graph, after)), next)();
    },
  };
}

function stop(kind: "abort" | "end", reason?: string): Fragment {
  return {
    emit(graph: Graph): Link {
      const detail = { ...(reason !== undefined && { reason }) };
      return register(graph, `${kind}-${fresh(graph)}`, {
        reads: [],
        requires: [],
        result: {},
        kind,
        ...detail,
        edges: [],
      });
    },
  };
}

const OBSERVATION = {
  source: "string",
  seq: "number",
  child: "number",
  at: "number",
  fact: "string",
  evidence: "string",
  payload: "object",
} as const;

function observation(
  id: string,
  options: Inputs & {
    readonly directory: string;
    readonly source: string;
    readonly fact: string;
    readonly after?: number;
    readonly deadline: Duration;
  },
): Producer<typeof OBSERVATION> {
  return producer(id, OBSERVATION, (graph, next) =>
    register(graph, id, {
      kind: "observe",
      ...waiting(options, options.deadline),
      source: options.source,
      directory: options.directory,
      fact: options.fact,
      after: options.after ?? 0,
      result: OBSERVATION,
      edges: edges(["accepted"], next),
    }),
  );
}

function worker<R extends ResultSchema>(id: string, options: AgentOptions<R>): Producer<R> {
  return producer(id, options.result, (graph, next) =>
    register(graph, id, {
      kind: "agent",
      ...waiting(options, options.deadline),
      ...(options.recovery !== undefined && { recovery: options.recovery }),
      session: bind(graph, options.session),
      prompt: options.prompt ?? id,
      ...(options.steers !== undefined && { steers: options.steers }),
      result: options.result ?? {},
      edges: edges(["accepted"], next),
    }),
  );
}

function requirePass(id: string): Fragment {
  return {
    emit(graph: Graph, next: Next): Link {
      const failure = stop("abort", `${id} did not pass`).emit(graph, next);
      return register(graph, `${id}.passed`, {
        kind: "branch",
        reads: [{ node: id, field: "ok" }],
        equals: true,
        isNegated: false,
        result: {},
        requires: [],
        edges: [
          { outcome: "yes", ...next() },
          { outcome: "no", ...failure },
        ],
      });
    },
  };
}

const VERDICT = { ok: "boolean" } as const;

/** The public step, not its private report, is the final fork member. Only a positive
 * path can run the pinned projection that publishes the report under the public id. */
function agentStep<R extends ResultSchema>(id: string, options: AgentOptions<R>): Producer<R> {
  const { verifier, check } = options;
  if (verifier === undefined && check === undefined) {
    return worker(id, options);
  }
  const report = worker(`${id}.report`, { ...options, prompt: options.prompt ?? id });
  const steps: Fragment[] = [report];
  const reads: WorkflowRead[] = [wire(report.output)];
  if (verifier !== undefined) {
    if (verifier.session.name === options.session.name) {
      throw new Error(`${id}: a verifier must use a different session`);
    }
    const review = worker(`${id}.verifier`, { ...verifier, reads: [report.output], result: VERDICT });
    steps.push(review, requirePass(review.id));
    reads.push(wire(review.output));
  }
  if (check !== undefined) {
    const receipt = call(`${id}.check`, "activity", { ...check, reads: [report.output], result: VERDICT });
    steps.push(receipt, requirePass(receipt.id));
    reads.push(wire(receipt.output));
  }
  const publication = producer(id, options.result, (graph, next) =>
    register(graph, id, {
      kind: "decision",
      run: "publish-verified",
      ...waiting({ reads }, "30s"),
      result: options.result ?? {},
      outcomes: ["accepted"],
      edges: edges(["accepted"], next),
    }),
  );
  return { ...publication, ...sequence(...steps, publication), entry: report.id };
}

export {
  agentStep,
  bind,
  call,
  edges,
  fresh,
  OBSERVATION,
  observation,
  predicate,
  producer,
  register,
  remember,
  sequence,
  stop,
  waiting,
  wire,
};
