import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import {
  type AgentAction,
  agentCatalog,
  type FactPlace,
  makeFact,
  readPriorText,
  runAdapter,
} from "./_cluster-capabilities.ts";

const PEER: string = import.meta.path;
const interruptibleCatalog: AdapterCatalog = {
  ...agentCatalog,
  actions: {
    ...agentCatalog.actions,
    cancelTurn: {
      type: "object",
      required: ["turnActionId"],
      properties: { turnActionId: { type: "string" } },
    },
  },
};

function turnUpdate(
  { id, outcome }: { readonly id: string; readonly outcome?: string },
  { sequence, generation, index }: FactPlace,
): unknown[] {
  const key = `${sequence}-${index}`;
  const turn = { id, generation, turnId: `turn-${id}` };
  if (outcome === undefined) {
    return [makeFact(`start-${key}`, "turn.started", { generation, payload: turn })];
  }
  return [
    makeFact(`end-${key}`, "turn.completed", { generation, payload: { ...turn, outcome } }),
    makeFact(`app-${key}`, "application", {
      generation,
      payload: { id, receipt: { application: `result-${id}`, turnId: turn.turnId, generation, outcome } },
    }),
  ];
}

async function interruptibleAgent(ledger: string): Promise<void> {
  let active: string | undefined;
  for await (const line of console) {
    const {
      id,
      name,
      payload,
    }: { id: string; name: string; payload: { brief: string; turnActionId?: string } } = JSON.parse(line);
    const prior = await readPriorText(ledger);
    if (name === "prompt" && active === undefined) {
      await Bun.stdout.write(`${JSON.stringify({ id })}\n`);
      await Bun.write(ledger, `${prior}${payload.brief} ${id}\n`);
      if (payload.brief === "old") {
        active = id;
      } else {
        await Bun.stdout.write(`${JSON.stringify({ id, outcome: "completed" })}\n`);
      }
    } else if (name === "cancelTurn" && active !== undefined && payload.turnActionId === active) {
      await Bun.write(ledger, `${prior}cancel ${active}\n`);
      await Bun.stdout.write(`${JSON.stringify({ id: active, outcome: "cancelled" })}\n`);
      active = undefined;
    } else {
      throw new Error(`Unexpected ${name} for active turn ${active}`);
    }
  }
}

if (Bun.main === PEER) {
  const [, , mode, path] = Bun.argv;
  if (mode === "interruptible-adapter") {
    await runAdapter(interruptibleCatalog, {
      inputOf: (action: AgentAction) => action,
      factsOf: turnUpdate,
    });
  } else if (mode === "interruptible-agent" && path !== undefined) {
    await interruptibleAgent(path);
  }
}

export { PEER };
