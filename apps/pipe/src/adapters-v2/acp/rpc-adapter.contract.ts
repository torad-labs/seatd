import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isCatalogFact } from "@seatd/protocol/pipe-interfaces-catalog";
import { parseJsonRecordLine } from "../../acp/acp-json.policy.ts";
import { adapterContract } from "../pipe-adapter.contract.ts";
import type { PipeAdapter } from "../pipe-adapter.port.ts";
import type { DriverAction, DriverResult, ProgramOutput } from "../pipe-adapter.types.ts";
import type { RpcAdapter } from "./rpc-adapter.service.ts";

interface Recording {
  create(): RpcAdapter;
  handshake: string[];
  input: string;
  output: string;
  names: string[];
}
// The one-write contract starts at readiness and replaces a still-live launcher.
// Process closure and drain require the host and extra actions. Scene.verify
// checks the unmodified six-interface catalog through actual launcher closure.
function connected(recording: Recording): PipeAdapter {
  const { driver, catalog, observers } = recording.create();
  return {
    catalog: {
      ...catalog,
      interfaces: catalog.interfaces.filter((name) => name !== "process@1" && name !== "drain@1"),
    },
    observers,
    driver: {
      async initialize(generation: number): Promise<DriverResult> {
        const first = await driver.initialize(generation);
        for (const chunk of recording.handshake) {
          await driver.receive({ generation, chunk });
        }
        return first;
      },
      act: (action: DriverAction) => driver.act(action),
      receive: (output: ProgramOutput) => driver.receive(output),
      replace: (generation: number) => driver.replace(generation),
      close: () => driver.close(),
    },
  };
}
function rpcContract(name: string, recording: Recording): void {
  adapterContract(name, {
    open: (): PipeAdapter => connected(recording),
    action: { generation: 1, id: "first", actor: "owner", name: "input", payload: { text: "hello" } },
    input: recording.input,
    output: recording.output,
    names: ["input", "queue", "queue", "input", "turnOpened", ...recording.names],
  });
}

const OPTIONS = {
  owner: "owner",
  cwd: "/work",
  grant: (): { delegate: string; capability: string } => ({ delegate: "guest", capability: "grant" }),
};
function line(frame: Fields): string {
  return `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`;
}
function result(id: number, resultFields: Fields): string {
  return line({ id, result: resultFields });
}
function methodOf(reply: DriverResult): unknown {
  return parseJsonRecordLine(reply.input.at(-1) ?? "")?.method;
}
function last(facts: readonly AdapterFact[], name: string): Fields {
  const found = facts.findLast((fact) => fact.name === name);
  if (found === undefined) {
    throw new Error(`missing ${name}`);
  }
  return found.payload;
}
class Scene {
  readonly adapter: RpcAdapter;
  readonly facts: AdapterFact[] = [];
  generation = 1;
  sequence = 0;
  constructor(adapter: RpcAdapter) {
    this.adapter = adapter;
  }
  keep(reply: DriverResult): DriverResult {
    this.facts.push(...reply.facts);
    return reply;
  }
  async start(): Promise<DriverResult> {
    const reply = this.keep(await this.adapter.driver.initialize(this.generation));
    this.facts.push(
      ...this.adapter.process(this.generation, { kind: "start", process: "agent", parent: null }),
    );
    return reply;
  }
  async replace(): Promise<DriverResult> {
    this.generation += 1;
    return this.keep(await this.adapter.driver.replace(this.generation));
  }
  async act(name: string, payload: Fields, id?: string, actor = "owner"): Promise<DriverResult> {
    this.sequence += 1;
    return this.keep(
      await this.adapter.driver.act({
        generation: this.generation,
        id: id ?? `a-${this.sequence}`,
        name,
        payload,
        actor,
      }),
    );
  }
  async read(...chunks: string[]): Promise<DriverResult> {
    return this.keep(
      await this.adapter.driver.receive({ generation: this.generation, chunk: chunks.join("") }),
    );
  }
  transcript(...frames: Fields[]): void {
    this.facts.push(
      ...this.adapter.transcript({
        session: "s",
        generation: this.generation,
        chunk: frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""),
      }),
    );
  }
  get turn(): unknown {
    return last(this.facts, "turnOpened").turn;
  }
  get prompt(): Fields {
    return last(this.facts, "promptOpened");
  }
  async refuse(name: string, payload: Fields, actor = "owner"): Promise<void> {
    const rejected = await this.act(name, payload, undefined, actor);
    if (rejected.outcome !== "refused" || rejected.input.length > 0) {
      throw new Error("stale or unauthorized answer was accepted");
    }
  }
  async answer(): Promise<DriverResult> {
    const payload = { ...this.prompt, decision: "allow" };
    await this.refuse("permission", { ...payload, call: "wrong" });
    await this.refuse("permission", { ...payload, native: "wrong" });
    await this.refuse("question", { ...payload, answers: {} });
    await this.refuse("permission", { ...payload, capability: "bad" }, "guest");
    const answer = await this.act("permission", payload, undefined, "guest");
    await this.refuse("permission", payload);
    return answer;
  }
  exit(): void {
    const { adapter, generation } = this;
    this.facts.push(...adapter.process(generation, { kind: "exit", process: "agent", code: 0 }));
    if (adapter.process(generation, { kind: "close" }).length > 0) {
      throw new Error("closed before output");
    }
    this.facts.push(...adapter.process(generation, { kind: "output", process: "agent", isComplete: true }));
  }
  async verify(): Promise<ReturnType<typeof verifyInterfaceConformance>> {
    const { adapter, facts } = this;
    facts.push(...adapter.process(this.generation, { kind: "close" }));
    await adapter.driver.close();
    if (!facts.every((f) => isCatalogFact(f, adapter.catalog))) {
      throw new Error("uncatalogued fact");
    }
    if (
      verifyInterfaceConformance(
        facts.filter((f) => f.name !== "promptSettled"),
        adapter.catalog.interfaces,
      ).ok
    ) {
      throw new Error("missing prompt settlement went undetected");
    }
    return verifyInterfaceConformance(facts, adapter.catalog.interfaces);
  }
}

export { last, line, methodOf, OPTIONS, result, rpcContract, Scene };
