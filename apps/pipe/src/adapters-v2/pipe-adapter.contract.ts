import { expect, test } from "bun:test";
import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isAdapterCatalog, isCatalogFact } from "@seatd/protocol/pipe-interfaces-catalog";
import type { PipeAdapter } from "./pipe-adapter.port.ts";
import type { DriverAction } from "./pipe-adapter.types.ts";

interface Fixture {
  open(): Promise<PipeAdapter> | PipeAdapter;
  action: DriverAction;
  input: string;
  output: string;
  names: readonly string[];
}
async function observe(adapter: PipeAdapter, chunk: string): Promise<AdapterFact[]> {
  const groups = await Promise.all(
    adapter.observers.map((reader) => reader.observe({ generation: 1, chunk })),
  );
  return groups.flat();
}

function adapterContract(name: string, fixture: Fixture): void {
  test(`${name} publishes only catalog facts and rejects late traffic after replacement`, async () => {
    const adapter = await fixture.open();
    const { driver, catalog } = adapter;
    try {
      expect(isAdapterCatalog(catalog)).toBe(true);
      expect((await driver.initialize(1)).outcome).toBe("accepted");
      expect((await driver.act({ ...fixture.action, name: "undeclared" })).outcome).toBe("refused");
      const result = await driver.act(fixture.action);
      expect(result.input).toEqual([fixture.input]);
      const facts = [...result.facts, ...(await observe(adapter, fixture.output))];
      expect(facts.map((fact) => fact.name)).toEqual([...fixture.names]);
      expect(facts.every((fact) => isCatalogFact(fact, catalog))).toBe(true);
      expect(verifyInterfaceConformance(facts, catalog.interfaces)).toMatchObject({ ok: true });
      expect((await driver.replace(2)).outcome).toBe("accepted");
      expect((await driver.act(fixture.action)).outcome).toBe("refused");
      expect(await observe(adapter, fixture.output)).toEqual([]);
    } finally {
      await driver.close();
    }
  });
}

// Bun 1.4.5 can stall concurrent subprocess tests in the rejects matcher (oven-sh/bun#45365).
async function failureOf(operation: Promise<unknown>): Promise<string> {
  const failure = await operation.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(failure instanceof Error)) {
    throw new Error("expected an adapter error");
  }
  return failure.message;
}

export { adapterContract, failureOf, observe };
