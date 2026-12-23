import { expect, test } from "bun:test";
import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { jsonlAdapter } from "./jsonl-adapter.service.ts";
import { adapterContract, observe } from "./pipe-adapter.contract.ts";

const catalog: AdapterCatalog = {
  adapter: "jsonl",
  revision: "1",
  interfaces: ["progress@1"],
  facts: { progress: { type: "object" } },
  actions: { start: { type: "object" } },
  evidenceKinds: ["protocol"],
};
adapterContract("jsonl", {
  open: () => jsonlAdapter(catalog, "event"),
  action: { generation: 1, id: "a", actor: "owner", name: "start", payload: { n: 2 } },
  input: '{"n":2,"event":"start"}\n',
  output: '{"event":"progress","metric":"loss","value":0.3}\n',
  names: ["progress"],
});
test("unknown events, broken records and inherited names are not facts", async () => {
  const adapter = jsonlAdapter(catalog, "event");
  await adapter.driver.initialize(1);
  expect(await observe(adapter, 'bad\n{"event":"toString"}\n{"event":"other"}\n')).toEqual([]);
});
