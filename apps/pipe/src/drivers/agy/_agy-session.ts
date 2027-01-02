import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeAdapter } from "../pipe-adapter.port.ts";
import type { DriverResult } from "../pipe-adapter.types.ts";
import { framed } from "../pipe-lines.policy.ts";
import { agyAdapter } from "./agy-adapter.service.ts";

function told(kind: string, status: string, more: Fields = {}): string {
  return framed({ source: "session", seq: 1, generation: 1, kind, status, ...more });
}

/** An adapter with a bridge that says what the test has it say. */
class Session {
  readonly adapter: PipeAdapter = agyAdapter("owner");
  readonly facts: AdapterFact[] = [];
  count = 0;

  async hears(...lines: string[]): Promise<DriverResult> {
    const result = await this.adapter.driver.receive({ generation: 1, chunk: lines.join("") });
    this.facts.push(...result.facts);
    return result;
  }
  act(name: string, payload: Fields, id?: string, actor = "owner"): Promise<DriverResult> {
    this.count += 1;
    return this.adapter.driver.act({ generation: 1, id: id ?? `a${this.count}`, actor, name, payload });
  }
  /** Each fact by its name and the words of it a test compares. */
  lines(...words: string[]): readonly string[] {
    return this.facts.map(({ name, payload }) =>
      [name, ...words.flatMap((word) => payload[word] ?? [])].map(String).join(" "),
    );
  }
  get card(): Fields {
    return this.facts.findLast(({ name }) => name === "promptOpened")?.payload ?? {};
  }
}

async function session(): Promise<Session> {
  const made = new Session();
  await made.adapter.driver.initialize(1);
  return made;
}

export { session, told };
