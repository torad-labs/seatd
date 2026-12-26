import { bridgeClientInfoOf } from "../acp/acp-client-info.policy.ts";
import type { CodexConnection, CodexRoster } from "./codex.types.ts";
import { CODEX_DEFAULT_CONTEXT_WINDOW, codexRosterOf } from "./codex-protocol.policy.ts";

/* What every Codex this translator starts is told first, and asked first: who speaks to it, and what models it has. */

/** Opens the protocol with a Codex just started. False when it did not take it. */
async function greetCodex(connection: CodexConnection): Promise<boolean> {
  const hello = await connection.request("initialize", {
    clientInfo: bridgeClientInfoOf({ hasTitle: true }),
    // Codex takes its background-terminal requests only from a client that says this; it changes nothing else.
    capabilities: { experimentalApi: true },
  });
  if (hello.kind !== "result") {
    return false;
  }
  connection.notify("initialized", {});
  return true;
}

async function codexRosterFrom(connection: CodexConnection): Promise<CodexRoster> {
  const listed = await connection.request("model/list", {});
  if (listed.kind === "result") {
    return codexRosterOf(listed.result);
  }
  return { models: [], contextWindow: CODEX_DEFAULT_CONTEXT_WINDOW, current: undefined };
}

export { codexRosterFrom, greetCodex };
