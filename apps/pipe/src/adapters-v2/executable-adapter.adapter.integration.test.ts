import { expect, test } from "bun:test";
import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import { PEER_PATH } from "./_stdio-peer.adapter.ts";
import { executableAdapter } from "./executable-adapter.adapter.ts";
import { HelperProcess } from "./helper-process.adapter.ts";
import { adapterContract, failureOf } from "./pipe-adapter.contract.ts";

const MORE_THAN_A_PIPE = 1_000_000;
const peer: string[] = [process.execPath, PEER_PATH];
adapterContract("executable", {
  open: () => executableAdapter({ argv: peer }),
  action: { generation: 1, id: "a", actor: "owner", name: "run", payload: { text: "test" } },
  input: '{"text":"test"}\n',
  output: "42\n",
  names: ["progress"],
});
test("an invalid handshake is refused, and a fact the catalog lacks is left out and told", async () => {
  expect(await failureOf(executableAdapter({ argv: [...peer, "bad"] }))).toContain("catalog first");
  const adapter = await executableAdapter({ argv: [...peer, "unknown"] });
  try {
    await adapter.driver.initialize(1);
    const result = await adapter.driver.receive({ generation: 1, chunk: "4" });
    expect(result).toMatchObject({ outcome: "accepted", facts: [] });
    expect(result.unread).toContain('"unknown" is not a fact its catalog declares');
  } finally {
    await adapter.driver.close();
  }
});
const nextGeneration = 3;
test("the retiring generation can precede replacement facts only during replacement", async () => {
  const { driver, catalog } = await executableAdapter({ argv: [...peer, "retire"] });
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
    const { driver } = await executableAdapter({ argv: [...peer, mode] });
    try {
      await driver.initialize(1);
      expect(await failureOf(driver.replace(nextGeneration))).toContain("invalid adapter response");
    } finally {
      await driver.close();
    }
  }
});
test("an adapter that never answers is given up, with what it last said", async () => {
  const script = `console.log(${JSON.stringify(JSON.stringify({ adapter: "mute", revision: "1", interfaces: [], facts: {}, actions: {}, evidenceKinds: ["process"] }))}); console.error("waiting for a lock"); setInterval(() => {}, 1000);`;
  const timeoutMs = 300;
  const adapter = await executableAdapter({ argv: [process.execPath, "-e", script], timeoutMs });
  expect(await failureOf(adapter.driver.initialize(1))).toBe(
    "the adapter failed: no answer within 300 ms; it last said: waiting for a lock",
  );
  expect(await failureOf(adapter.driver.initialize(1))).toBe("the adapter is not running");
});

test("an adapter that stops reading is given up like one that stops answering", async () => {
  const catalog = {
    adapter: "deaf",
    revision: "1",
    interfaces: [],
    facts: {},
    actions: {},
    evidenceKinds: [],
  };
  const script = `echo '${JSON.stringify(catalog)}'; exec sleep 20`;
  const helper = new HelperProcess({ what: "adapter", argv: ["/bin/sh", "-c", script], timeoutMs: 300 });
  await helper.introduction((value) => value);
  const more = "x".repeat(MORE_THAN_A_PIPE);
  expect(await failureOf(helper.exchange({ more }, (value) => value))).toBe(
    "the adapter failed: no answer within 300 ms",
  );
  expect(helper.isClosed).toBe(true);
});
