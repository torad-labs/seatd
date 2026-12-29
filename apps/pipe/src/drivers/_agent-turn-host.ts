import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { PipeDriver } from "./pipe-adapter.port.ts";
import type { DriverResult } from "./pipe-adapter.types.ts";

/* How the agent-turn tests ask an adapter for something as its host, and read the facts it answers with. */

function findFact(facts: readonly AdapterFact[], name: string): AdapterFact | undefined {
  return facts.find((fact) => fact.name === name);
}

function receiptOf(fact: AdapterFact | undefined): Record<string, unknown> {
  const receipt = fact?.payload.receipt;
  if (!isObject(receipt)) {
    throw new Error("expected receipt object on application fact");
  }
  return receipt;
}

/** What the host asks of `driver` in its first generation. */
function hostAct(
  driver: PipeDriver,
  action: Pick<Parameters<PipeDriver["act"]>[0], "id" | "name" | "payload">,
): Promise<DriverResult> {
  return driver.act({ generation: 1, actor: "host", ...action });
}

export { findFact, hostAct, receiptOf };
