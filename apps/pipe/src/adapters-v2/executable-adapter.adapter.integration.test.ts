import { expect, test } from "bun:test";
import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import { PEER_PATH } from "./_stdio-peer.adapter.ts";
import { executableAdapter } from "./executable-adapter.adapter.ts";
import { adapterContract, failureOf, observe } from "./pipe-adapter.contract.ts";

const peer: string[] = [process.execPath, PEER_PATH];
adapterContract("executable", {
  open: () => executableAdapter(peer),
  action: { generation: 1, id: "a", actor: "owner", name: "run", payload: { text: "test" } },
  input: '{"text":"test"}\n',
  output: "42\n",
  names: ["progress"],
});
test("host refuses invalid handshake and out-of-catalog replies", async () => {
  expect(await failureOf(executableAdapter([...peer, "bad"]))).toContain("catalog first");
  const adapter = await executableAdapter([...peer, "unknown"]);
  try {
    await adapter.driver.initialize(1);
    expect(await failureOf(observe(adapter, "4"))).toContain("invalid adapter response");
  } finally {
    await adapter.driver.close();
  }
});
const nextGeneration = 3;
test("the retiring generation can precede replacement facts only during replacement", async () => {
  const { driver, catalog } = await executableAdapter([...peer, "retire"]);
  try {
    const opening = await driver.initialize(1);
    const replacement = await driver.replace(nextGeneration);
    expect(replacement.facts.map((fact) => fact.generation)).toEqual([1, nextGeneration]);
    const trace = [...opening.facts, ...replacement.facts];
    expect(verifyInterfaceConformance(trace, catalog.interfaces).ok).toBe(true);
    const output = driver.receive({ generation: nextGeneration, chunk: "" });
    expect(await failureOf(output)).toContain("invalid adapter response");
  } finally {
    await driver.close();
  }
});
test("retirement cannot follow new facts or name a different generation", async () => {
  for (const mode of ["reverse", "foreign"]) {
    const { driver } = await executableAdapter([...peer, mode]);
    try {
      await driver.initialize(1);
      expect(await failureOf(driver.replace(nextGeneration))).toContain("invalid adapter response");
    } finally {
      await driver.close();
    }
  }
});
