import { routeAction } from "@seatd/program/authority";
import { expr } from "@seatd/program/expr";
import {
  type Binding,
  type Choice,
  type CleanupIntent,
  type Controller,
  type ControllerIntent,
  type Effect,
  type Exit,
  type Expr,
  type Fields,
  type Port,
  port,
  type Reducer,
  type RequestIntent,
  type Route,
  type Shape,
} from "@seatd/program/program";
import { sameShape } from "@seatd/program/schema-match";

type Handle = Pick<Binding, "id" | "declaration" | "operations">;

interface Rule extends Controller {
  readonly ports?: Readonly<Record<string, Shape>>;
}

function outcome(operation: NonNullable<Handle["operations"][string]>): Port {
  const outcomes = new Map<string, Shape>(Object.entries(operation.outcomes));
  const key = operation.success ?? outcomes.keys().next().value;
  if (key === undefined || key.length === 0 || !outcomes.has(key)) {
    throw new Error("World operation requires a declared success outcome");
  }
  return port(key, outcomes.get(key));
}

function compatible(source: Effect, target: Effect): boolean {
  const entries = Object.entries(source.outcomes);
  return (
    sameShape(source.input, target.input) &&
    entries.length === Object.keys(target.outcomes).length &&
    entries.every(([key, shape]) => {
      const targetShape = target.outcomes[key];
      return targetShape !== undefined && sameShape(shape, targetShape);
    })
  );
}

/** Resolve at expansion time. No production declaration or executable survives in the compiled grant. */
function substitution(production: readonly Handle[], world: Handle): Route[] {
  const routes: Route[] = [];
  for (const binding of production) {
    for (const [key, operation] of Object.entries(binding.operations)) {
      const action = `${binding.id}.${key}`;
      const replacement = world.operations[key];
      if (replacement && compatible(operation, replacement)) {
        routes.push({ action, intercept: `${world.id}.${key}` });
      } else {
        routes.push({ action, forbid: true });
      }
    }
  }
  return routes;
}

interface Refusal {
  readonly event: string;
  readonly shape: Shape;
  readonly payload: Fields;
}

interface Scope {
  readonly routes: readonly Route[];
  readonly participantRoutes?: readonly Route[];
  readonly refusals?: ReadonlyMap<string, Refusal>;
  readonly allowed: ReadonlyMap<string, string>;
  readonly locals: ReadonlyMap<string, string>;
  readonly sealed: ReadonlySet<string>;
  readonly fence?: {
    readonly advanced: string;
    readonly action: string;
    readonly epoch: Expr;
    readonly observationVersion: Expr;
  };
}

function resolve(action: string, scope: Scope): { action: string; cap: string } {
  const proposed = routeAction({ action, routes: scope.participantRoutes ?? [], timeoutMs: 1 }, action);
  if (proposed === undefined) {
    throw new Error(`Forbidden participant action: ${action}`);
  }
  const target = routeAction({ action, routes: scope.routes, timeoutMs: 1 }, proposed);
  if (target !== undefined && target.length > 0) {
    const cap = scope.allowed.get(target);
    if (cap !== undefined && cap.length > 0) {
      return { action: target, cap };
    }
  }
  throw new Error(`Forbidden or unbound exercise action: ${action}`);
}

function cleanups(entries: readonly CleanupIntent[] | undefined, scope: Scope): { onExit?: CleanupIntent[] } {
  if (!entries) {
    return {};
  }
  return { onExit: entries.map((entry) => ({ ...entry, ...resolve(entry.action, scope) })) };
}

function bindReply(exit: RequestIntent, scope: Scope): RequestIntent {
  if (!exit.reply) {
    return exit;
  }
  const wake = bindExit(exit.reply.wake, scope);
  if (wake.kind !== "awakeable") {
    throw new Error("Expected a reply wake");
  }
  return { ...exit, reply: { ...exit.reply, wake } };
}

function bindExit(exit: Exit, scope: Scope): Exit {
  if (exit.kind === "stop") {
    throw new Error("The exercise host, not its participant, owns settlement");
  }
  const cleanup = cleanups(exit.onExit, scope);
  if (exit.kind === "request") {
    const refusal = scope.refusals?.get(exit.action);
    if (refusal) {
      const payload = Object.fromEntries(
        Object.entries(refusal.payload).map(([key, value]) => [key, expr.lit(value)]),
      );
      return { kind: "emit", port: scope.locals.get(refusal.event) ?? refusal.event, payload, ...cleanup };
    }
    const target = resolve(exit.action, scope);
    const bound = bindReply(exit, scope);
    if (target.action === scope.fence?.action) {
      const { epoch, observationVersion } = scope.fence;
      const reads = Object.fromEntries(
        Object.entries(exit.reads).filter(([key]) => key !== "epoch" && key !== "observationVersion"),
      );
      return {
        ...bound,
        ...target,
        ...cleanup,
        reads,
        payload: { ...exit.payload, epoch, observationVersion },
      };
    }
    return { ...bound, ...target, ...cleanup };
  }
  if (scope.sealed.has(exit.port) || exit.port === scope.fence?.advanced) {
    throw new Error(`Participant cannot produce sealed port: ${exit.port}`);
  }
  const localPort = scope.locals.get(exit.port) ?? exit.port;
  if (exit.kind === "awakeable") {
    return { ...exit, ...cleanup, port: localPort, onExpire: bindExit(exit.onExpire, scope) };
  }
  return { ...exit, ...cleanup, port: localPort };
}

function bindBranch(intent: Choice | Exit, scope: Scope): Choice | Exit {
  if (intent.kind !== "choose") {
    return bindExit(intent, scope);
  }
  if ("options" in intent) {
    const options = Object.entries(intent.options).map(([key, exit]) => [key, bindExit(exit, scope)]);
    return { ...intent, options: Object.fromEntries(options) };
  }
  return { ...intent, yes: bindExit(intent.yes, scope), no: bindExit(intent.no, scope) };
}

function bindIntent(intent: ControllerIntent, scope: Scope): ControllerIntent {
  if (intent.kind === "match") {
    return {
      ...intent,
      branches: intent.branches.map((branch) => ({ ...branch, intent: bindBranch(branch.intent, scope) })),
    };
  }
  return bindBranch(intent, scope);
}

function bindRule(rule: Rule, scope: Scope): Rule {
  if (scope.sealed.has(rule.when)) {
    throw new Error(`Participant cannot subscribe to sealed port: ${rule.when}`);
  }
  const local = (key: string): string => scope.locals.get(key) ?? key;
  const ports = Object.entries(rule.ports ?? {}).map(([key, shape]) => [local(key), shape]);
  const emits = new Set(rule.emits?.map(local));
  if (scope.refusals && scope.refusals.size > 0) {
    const actions = new Set<string>();
    requested(rule.intent, actions);
    for (const action of actions) {
      const refusal = scope.refusals.get(action);
      if (refusal) {
        emits.add(local(refusal.event));
        ports.push([local(refusal.event), refusal.shape]);
      }
    }
  }
  return {
    ...rule,
    when: local(rule.when),
    intent: bindIntent(rule.intent, scope),
    ...(rule.requests && {
      requests: rule.requests
        .filter((action) => scope.refusals?.has(action) !== true)
        .map((action) => resolve(action, scope).action),
    }),
    ...(emits.size > 0 && { emits: [...emits] }),
    ...(rule.wakes && { wakes: rule.wakes.map(local) }),
    ports: Object.fromEntries(ports),
  };
}

function requested(intent: ControllerIntent, used: Set<string>): void {
  if (intent.kind === "request") {
    used.add(intent.action);
    if (intent.reply) {
      requested(intent.reply.wake.onExpire, used);
    }
  } else if (intent.kind === "match") {
    for (const branch of intent.branches) {
      requested(branch.intent, used);
    }
  } else if (intent.kind === "choose") {
    let options: ControllerIntent[];
    if ("options" in intent) {
      options = Object.values(intent.options);
    } else {
      options = [intent.yes, intent.no];
    }
    for (const option of options) {
      requested(option, used);
    }
  } else if (intent.kind === "awakeable") {
    requested(intent.onExpire, used);
  }
}

/** Only ordinary requests have subscriptions. A cleanup is a finalizer, not another episode. */
function activeBindings(caps: readonly Binding[], rules: readonly (Rule | Reducer)[]): Binding[] {
  const used = new Set<string>();
  for (const rule of rules) {
    if ("intent" in rule) {
      requested(rule.intent, used);
    }
  }
  return caps.map((binding) => {
    const operations = Object.entries(binding.operations).filter(([key]) => used.has(`${binding.id}.${key}`));
    return { ...binding, operations: Object.fromEntries(operations) };
  });
}

export type { Handle, Refusal, Rule, Scope };
export { activeBindings, bindRule, compatible, outcome, requested, resolve, substitution };
