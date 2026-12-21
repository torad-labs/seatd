import { expect, test } from "bun:test";
import { PEER_PATH } from "./_stdio-peer.adapter.ts";
import { executableAdapter } from "./executable-adapter.adapter.ts";
import { adapterContract, observe } from "./pipe-adapter.contract.ts";

const peer: string[] = [process.execPath, PEER_PATH];
adapterContract("executable", {
  open: () => executableAdapter(peer),
  action: { generation: 1, id: "a", actor: "owner", name: "run", payload: { text: "test" } },
  input: '{"text":"test"}\n',
  output: "42\n",
  names: ["progress"],
});
test("host refuses invalid handshake and out-of-catalog replies", async () => {
  await expect(executableAdapter([...peer, "bad"])).rejects.toThrow("catalog first");
  const adapter = await executableAdapter([...peer, "unknown"]);
  try {
    await adapter.driver.initialize(1);
    await expect(observe(adapter, "4")).rejects.toThrow("invalid adapter response");
  } finally {
    await adapter.driver.close();
  }
});
