import { createJsonRpcChild } from "../_jsonrpc-child.ts";
import { jsonRpcChannelContract } from "../jsonrpc-channel.contract.ts";
import { createAcpChannel } from "./acp-channel.adapter.ts";

/* ACP's stdio channel, run against the JSON-RPC channel contract over a child faked at the pipe. */

jsonRpcChannelContract("ACP", (options: { readonly requestTimeoutMs: number }) => {
  const child = createJsonRpcChild();
  return { connection: createAcpChannel(child, options.requestTimeoutMs), child };
});
