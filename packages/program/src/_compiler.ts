import { capsFor } from "./capabilities.policy.ts";
import { endpointFor, pin } from "./endpoint.policy.ts";
import type { EvalScope, Expr, Fields, StateValue } from "./expr.policy.ts";
import { evalExpr } from "./expr-eval.policy.ts";
import { compose } from "./fragments.ts";
import { cap } from "./program.types.ts";
import type { CheckObjective, Endpoint } from "./program-data.types.ts";
import {
  checkWorkspaceWaits,
  compileOpenTopologySource,
  compileProgram,
  deriveObjective,
  verifyLink,
} from "./reactions.policy.ts";
import { bindingRules, checkObservations } from "./signal-profile.policy.ts";
import { stdioFor } from "./stdio.policy.ts";

// Return the post-evaluation event too: a process boundary alone would hide mutation.
function evaluate(expression: Expr, scope: EvalScope): { value: StateValue; event: Fields } {
  return { value: evalExpr(expression, scope), event: scope.event };
}

function endpoint(objective: CheckObjective, actions: readonly string[]): Endpoint | undefined {
  return endpointFor(objective, new Set(actions));
}

function binding(...args: Parameters<typeof cap.program>): ReturnType<typeof cap.program>["declaration"] {
  return cap.program(...args).declaration;
}

function agentBinding(...args: Parameters<typeof cap.agent>): ReturnType<typeof cap.agent>["declaration"] {
  return cap.agent(...args).declaration;
}

function capabilities(objective: CheckObjective, actions: readonly string[]): ReturnType<typeof capsFor> {
  return capsFor(objective, new Set(actions));
}

interface Stages {
  binding: typeof binding;
  agent: typeof agentBinding;
  caps: typeof capabilities;
  program: typeof compileProgram;
  objective: typeof deriveObjective;
  child: typeof compileOpenTopologySource;
  link: typeof verifyLink;
  waits(goal: CheckObjective): void;
  fragment: typeof compose;
  expression: typeof evaluate;
  endpoint: typeof endpoint;
  pin: typeof pin;
  stdio: typeof stdioFor;
  signals: typeof bindingRules;
  observations: typeof checkObservations;
}

type Request = {
  [Stage in keyof Stages]: { stage: Stage; args: Parameters<Stages[Stage]> };
}[keyof Stages];

function run(request: Request): unknown {
  switch (request.stage) {
    case "binding":
      return binding(...request.args);
    case "agent":
      return agentBinding(...request.args);
    case "caps":
      return capabilities(...request.args);
    case "program":
      return compileProgram(...request.args);
    case "objective":
      return deriveObjective(...request.args);
    case "child":
      return compileOpenTopologySource(...request.args);
    case "link":
      return verifyLink(...request.args);
    case "waits":
      checkWorkspaceWaits(...request.args);
      return undefined;
    case "fragment":
      return compose(...request.args);
    case "expression":
      return evaluate(...request.args);
    case "endpoint":
      return endpoint(...request.args);
    case "pin":
      return pin(...request.args);
    case "stdio":
      return stdioFor(...request.args);
    case "signals":
      return bindingRules(...request.args);
    case "observations":
      checkObservations(...request.args);
      return undefined;
    default:
      throw new Error("Unknown compiler stage");
  }
}

function respond(request: Request): string {
  try {
    return JSON.stringify({ value: run(request) });
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return JSON.stringify({ error: error.message });
  }
}

if (process.argv[1] === import.meta.path) {
  const request: Request = await Bun.stdin.json();
  await Bun.write(Bun.stdout, respond(request));
}

class CompilerError extends Error {}

function compile<Stage extends keyof Stages>(
  stage: Stage,
  ...args: Parameters<Stages[Stage]>
): ReturnType<Stages[Stage]> {
  const child = Bun.spawnSync([process.execPath, "--no-install", import.meta.path], {
    stdin: new TextEncoder().encode(JSON.stringify({ stage, args })),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!child.success) {
    throw new Error(child.stderr.toString());
  }
  const reply: { value: ReturnType<Stages[Stage]> } | { error: string } = JSON.parse(child.stdout.toString());
  if ("error" in reply) {
    throw new CompilerError(reply.error);
  }
  return reply.value;
}

export { CompilerError, compile };
