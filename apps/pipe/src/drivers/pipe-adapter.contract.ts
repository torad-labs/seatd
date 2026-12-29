import { expect, test } from "bun:test";
import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isAdapterCatalog, isCatalogFact } from "@seatd/protocol/pipe-interfaces-catalog";
import { CORE, isCoreName } from "@seatd/protocol/pipe-interfaces-core";
import type { PipeAdapter } from "./pipe-adapter.port.ts";
import type { DriverAction } from "./pipe-adapter.types.ts";

interface Fixture {
  open(): Promise<PipeAdapter> | PipeAdapter;
  action: DriverAction;
  input: string;
  output: string;
  names: readonly string[];
  /** Lines that cannot open a turn or publish facts, even while an input is outstanding. */
  ignoredBeforeOutput?: readonly string[];
  /** Required details of a named fact, in addition to its exact place in the trace. */
  payloads?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}
/** The facts the adapter makes of `chunk`, said by the program's first launch. */
async function observe({ driver }: PipeAdapter, chunk: string): Promise<readonly AdapterFact[]> {
  return (await driver.receive({ generation: 1, chunk })).facts;
}

function interfaceOf(fact: string): string {
  if (isCoreName(fact)) {
    return CORE[fact];
  }
  return fact;
}

/** Throws when what an adapter told of one program, from its start to its end, does not hold together. */
function holdTogether({ catalog }: PipeAdapter, facts: readonly AdapterFact[]): void {
  if (!facts.every((fact) => isCatalogFact(fact, catalog))) {
    throw new Error("a fact is not as the catalog has it");
  }
  const told = new Set(facts.map(({ name }) => interfaceOf(name)));
  const verdict = verifyInterfaceConformance(
    facts,
    catalog.interfaces.filter((name) => told.has(name)),
  );
  if (!verdict.ok) {
    throw new Error(`the facts do not hold together: ${verdict.reason}`);
  }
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
      for (const chunk of fixture.ignoredBeforeOutput ?? []) {
        expect(await observe(adapter, chunk), chunk).toEqual([]);
      }
      const facts = [...result.facts, ...(await observe(adapter, fixture.output))];
      expect(facts.map((fact) => fact.name)).toEqual([...fixture.names]);
      for (const [factName, payload] of Object.entries(fixture.payloads ?? {})) {
        expect(facts.find((fact) => fact.name === factName)?.payload, factName).toMatchObject(payload);
      }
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

export { adapterContract, failureOf, holdTogether, observe };
