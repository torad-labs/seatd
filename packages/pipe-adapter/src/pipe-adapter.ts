import { AdapterPeer } from "./adapter-peer.service.ts";
import type { AdapterDefinition } from "./pipe-adapter.types.ts";

/*
 * What a TypeScript adapter is written with (docs/pipe-adapters-v2.md): its catalog, a reader for each run of the
 * program, and `runAdapter`, which speaks to `seatd-pipe` over standard input and output until it hangs up. What is
 * written to standard output is the protocol's alone, so an adapter says anything else on standard error.
 */

async function* requests(): AsyncGenerator<unknown, void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of Bun.stdin.stream()) {
    const lines = `${rest}${decoder.decode(chunk, { stream: true })}`.split("\n");
    rest = lines.pop() ?? "";
    yield* lines.map((line): unknown => JSON.parse(line));
  }
}

async function runAdapter(definition: AdapterDefinition): Promise<void> {
  const peer = new AdapterPeer(definition, (words: string): void => {
    process.stderr.write(`${words}\n`);
  });
  await Bun.write(Bun.stdout, `${JSON.stringify(definition.catalog)}\n`);
  for await (const request of requests()) {
    const reply = await peer.answer(request);
    await Bun.write(Bun.stdout, `${JSON.stringify(reply)}\n`);
  }
}

export type {
  AdapterCatalog,
  AdapterFact,
  CorePayloads,
  Fields,
} from "@seatd/protocol/pipe-interfaces.types";
export type {
  ActionOutcome,
  AdapterAction,
  AdapterDefinition,
  AdapterReply,
  FactOptions,
  ProgramReader,
  ProgramRun,
} from "./pipe-adapter.types.ts";
export { runAdapter };
