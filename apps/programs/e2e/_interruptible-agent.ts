import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { type AgentFrame, agentCatalog, makeFact, readPriorText } from "./_cluster-capabilities.ts";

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

function turnUpdate(raw: string, generation: number, key: string): unknown[] {
  const { id, outcome }: { id: string; outcome?: string } = JSON.parse(raw);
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

async function runAgentAdapter(): Promise<void> {
  const catalog = interruptibleCatalog;
  await Bun.stdout.write(`${JSON.stringify(catalog)}\n`);
  let tail = "";
  for await (const line of console) {
    const frame: AgentFrame = JSON.parse(line);
    const { sequence, generation } = frame;
    const input: string[] = [];
    if (frame.kind === "action") {
      const message = frame.action;
      input.push(`${JSON.stringify(message)}\n`);
    }
    const facts: unknown[] = [];
    if (frame.kind === "output") {
      const lines = (tail + frame.chunk).split("\n");
      tail = lines.pop() ?? "";
      for (const raw of lines) {
        facts.push(...turnUpdate(raw, generation, `${sequence}-${facts.length}`));
      }
    }
    await Bun.stdout.write(`${JSON.stringify({ sequence, input, facts, outcome: "accepted" })}\n`);
  }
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
    await runAgentAdapter();
  } else if (mode === "interruptible-agent" && path !== undefined) {
    await interruptibleAgent(path);
  }
}

export { PEER };
