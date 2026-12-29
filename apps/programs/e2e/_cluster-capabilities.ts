import type { AdapterCatalog, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";
import type { Receipt, Request } from "../src/run/reactions.policy.ts";

const PEER: string = import.meta.path;
const APP_ID_LEN = 8;

const toolCommand: PayloadSchema = {
  type: "object",
  required: ["id", "request"],
  properties: { id: { type: "string" }, request: { type: "object" } },
};

const appFact: PayloadSchema = {
  type: "object",
  required: ["id", "receipt"],
  properties: { id: { type: "string" }, receipt: { type: "object" } },
};

function toolCatalog(adapter: string, actions: readonly string[]): AdapterCatalog {
  return {
    adapter,
    revision: "1",
    interfaces: [`example/${adapter}@1`],
    evidenceKinds: ["protocol"],
    actions: Object.fromEntries(actions.map((name) => [name, toolCommand])),
    facts: { application: appFact },
  };
}

const agentCatalog: AdapterCatalog = {
  adapter: "agent-turn:gate1-agent",
  revision: "1",
  interfaces: ["seatd/agent-turn@1"],
  evidenceKinds: ["protocol"],
  actions: {
    prompt: { type: "object", required: ["brief"], properties: { brief: { type: "string" } } },
  },
  facts: {
    "turn.started": {
      type: "object",
      required: ["id", "turnId", "generation"],
      properties: { id: { type: "string" }, turnId: { type: "string" }, generation: { type: "integer" } },
    },
    "turn.tool": {
      type: "object",
      required: ["id", "turnId", "call", "tool", "status"],
      properties: { id: { type: "string" }, turnId: { type: "string" } },
    },
    "turn.output": {
      type: "object",
      required: ["id", "turnId", "text"],
      properties: { id: { type: "string" }, turnId: { type: "string" }, text: { type: "string" } },
    },
    "turn.completed": {
      type: "object",
      required: ["id", "turnId", "outcome", "generation"],
      properties: { id: { type: "string" }, turnId: { type: "string" }, outcome: { type: "string" } },
    },
    application: appFact,
  },
};

interface ToolAction {
  readonly id: string;
  readonly name: string;
  readonly payload: { readonly id: string; readonly request: Request };
}

interface AgentAction {
  readonly id: string;
  readonly name: string;
  readonly payload: { readonly brief: string };
}

/** Where a result was read: the frame it came in, and how many facts that frame already gave. */
interface FactPlace {
  readonly sequence: number;
  readonly generation: number;
  readonly index: number;
}

interface Mapping<Action, Result> {
  /** What the native process is told of an action, as one JSON line. */
  inputOf(action: Action): unknown;
  /** The facts in one JSON line of the native process. */
  factsOf(result: Result, place: FactPlace): readonly unknown[];
}

/** An executable adapter: it introduces its catalog, then answers each frame with input and facts. */
async function runAdapter<Action, Result>(
  catalog: AdapterCatalog,
  { inputOf, factsOf }: Mapping<Action, Result>,
): Promise<void> {
  await Bun.stdout.write(`${JSON.stringify(catalog)}\n`);
  let tail = "";
  for await (const line of console) {
    const frame: {
      readonly sequence: number;
      readonly generation: number;
      readonly kind: string;
      readonly action: Action;
      readonly chunk: string;
    } = JSON.parse(line);
    const { sequence, generation } = frame;
    const input: string[] = [];
    if (frame.kind === "action") {
      input.push(`${JSON.stringify(inputOf(frame.action))}\n`);
    }
    const facts: unknown[] = [];
    if (frame.kind === "output") {
      const lines = (tail + frame.chunk).split("\n");
      tail = lines.pop() ?? "";
      for (const result of lines) {
        facts.push(...factsOf(JSON.parse(result), { sequence, generation, index: facts.length }));
      }
    }
    await Bun.stdout.write(`${JSON.stringify({ sequence, input, facts, outcome: "accepted" })}\n`);
  }
}

async function readPriorText(path: string): Promise<string> {
  if (await Bun.file(path).exists()) {
    return await Bun.file(path).text();
  }
  return "";
}

function deliveryOf({ payload }: ToolAction): unknown {
  return payload;
}

async function runToolAdapter(
  catalog: AdapterCatalog,
  prefix: string,
  inputOf: (action: ToolAction) => unknown = deliveryOf,
): Promise<void> {
  await runAdapter(catalog, {
    inputOf,
    factsOf: (payload: Record<string, unknown>, { sequence, generation, index }: FactPlace) => [
      makeFact(`${prefix}-${sequence}-${index}`, "application", { generation, payload }),
    ],
  });
}

async function runToolProcess(
  ledgerPath: string,
  prefix: string,
  outcomeFor: (action: string) => string,
): Promise<void> {
  for await (const line of console) {
    const { id, request }: { readonly id: string; readonly request: Request } = JSON.parse(line);
    const application = `${prefix}-${crypto.randomUUID().slice(0, APP_ID_LEN)}`;
    const receipt: Receipt = {
      request,
      application,
      outcome: outcomeFor(request.action),
      fields: { checkedAction: request.action },
      ...(request.ticket && { served: request.ticket.revision }),
    };
    const prior = await readPriorText(ledgerPath);
    await Bun.write(
      ledgerPath,
      `${prior}${JSON.stringify({ action: request.action, operation: request.operation })}\n`,
    );
    await Bun.stdout.write(`${JSON.stringify({ id, receipt })}\n`);
  }
}

function makeFact(
  id: string,
  name: string,
  options: { readonly generation: number; readonly payload: Record<string, unknown> },
): Record<string, unknown> {
  return {
    id,
    generation: options.generation,
    revision: agentCatalog.revision,
    parents: [],
    evidence: "protocol",
    name,
    payload: options.payload,
  };
}

/** A turn as the native process of an agent reports it. */
interface AgentTurn {
  readonly id: string;
  readonly turnId: string;
  readonly brief: string;
}

function agentTurnFacts(
  { id, turnId, brief }: AgentTurn,
  { sequence, generation, index }: FactPlace,
): unknown[] {
  const usage = { quantity: 10, unit: "tokens", measurement: "exact" };
  const summary = `done:${brief}`;
  return [
    makeFact(`started-${sequence}-${index}`, "turn.started", {
      generation,
      payload: { id, turnId, generation, model: "mock-agent-1", checkpoint: "ckpt-1" },
    }),
    makeFact(`tool-${sequence}-${index}`, "turn.tool", {
      generation,
      payload: { id, turnId, call: "c1", tool: "inspect", status: "ok" },
    }),
    makeFact(`out-${sequence}-${index}`, "turn.output", {
      generation,
      payload: { id, turnId, text: summary, kind: "text" },
    }),
    makeFact(`done-${sequence}-${index}`, "turn.completed", {
      generation,
      payload: {
        id,
        turnId,
        outcome: "completed",
        generation,
        model: "mock-agent-1",
        checkpoint: "ckpt-1",
        summary,
        usage,
      },
    }),
    makeFact(`app-${sequence}-${index}`, "application", {
      generation,
      payload: {
        id,
        receipt: {
          application: `agent-app-${turnId}`,
          outcome: "completed",
          turnId,
          generation,
          model: "mock-agent-1",
          checkpoint: "ckpt-1",
          summary,
          usage,
        },
      },
    }),
  ];
}

async function runAgentAdapter<Result>(
  catalog: AdapterCatalog,
  factsOf: Mapping<AgentAction, Result>["factsOf"],
): Promise<void> {
  await runAdapter(catalog, {
    inputOf: ({ id, payload }: AgentAction) => ({ id, brief: payload.brief }),
    factsOf,
  });
}

async function runAgentProcess(ledgerPath: string, prefix: string): Promise<void> {
  let count = 0;
  for await (const line of console) {
    const { id, brief }: { readonly id: string; readonly brief: string } = JSON.parse(line);
    count += 1;
    const turnId = `${prefix}-${count}`;
    const prior = await readPriorText(ledgerPath);
    await Bun.write(ledgerPath, `${prior}${JSON.stringify({ turnId, brief })}\n`);
    await Bun.stdout.write(`${JSON.stringify({ id, turnId, brief })}\n`);
  }
}

if (Bun.main === PEER) {
  const [, , mode, ledgerPath] = process.argv;
  if (mode === "checker-adapter") {
    await runToolAdapter(toolCatalog("gate1-checker", ["verify", "closeChecker"]), "checker");
  } else if (mode === "checker-proc" && ledgerPath !== undefined) {
    await runToolProcess(ledgerPath, "chk", (action) => {
      if (action.endsWith("closeChecker")) {
        return "checker.closed";
      }
      return "checker.verified";
    });
  } else if (mode === "builds-adapter") {
    await runToolAdapter(toolCatalog("gate1-builds", ["compile"]), "builds");
  } else if (mode === "builds-proc" && ledgerPath !== undefined) {
    await runToolProcess(ledgerPath, "bld", () => "build.compiled");
  } else if (mode === "agent-adapter") {
    await runAgentAdapter(agentCatalog, agentTurnFacts);
  } else if (mode === "agent-proc" && ledgerPath !== undefined) {
    await runAgentProcess(ledgerPath, "turn");
  }
}

export type { AgentAction, AgentTurn, FactPlace, ToolAction };
export {
  agentCatalog,
  appFact,
  makeFact,
  PEER,
  readPriorText,
  runAdapter,
  runAgentAdapter,
  runAgentProcess,
  runToolAdapter,
  toolCatalog,
};
