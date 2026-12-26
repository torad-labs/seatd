import { expect, test } from "bun:test";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { ACP_CATALOG } from "../adapters-v2/acp/rpc-catalog.policy.ts";
import { claudeStreamAdapter } from "../adapters-v2/claude-stream-adapter.service.ts";
import {
  factEvent,
  fieldOfFirst,
  makeFact,
  parseFrames,
  requireAction,
} from "./_translator-test-fixtures.ts";
import { acpTranslator } from "./acp-translator.service.ts";
import { openTranslator } from "./pipe-translator.service.ts";

/* The modes an editor is offered, and what it hears of the one it sets. */

function rpc(id: string, method: string, params: Fields): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

test("an editor is told the modes its program takes, and each it sets is answered with what the program said", async () => {
  const { catalog } = claudeStreamAdapter("editor");
  const at = { source: "pipe:acp-mode", sessionId: "s", actor: "editor", generation: 1, catalog };
  const opened = await openTranslator(acpTranslator(), at);
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  const { session } = opened;
  const described = await session.onClient(rpc("open", "session/new", {}));
  expect(fieldOfFirst(described.frames, "result", "modes")).toMatchObject({
    currentModeId: "default",
    availableModes: [{ id: "default" }, { id: "acceptEdits" }, { id: "plan" }, { id: "bypassPermissions" }],
  });

  for (const [id, receipt, answer] of [
    ["taken", { outcome: "applied" }, { result: {} }],
    [
      "refused",
      {
        outcome: "refused",
        reason: "driver_refused",
        failure: { kind: "refused", words: "not in this mode" },
      },
      { error: { message: "not in this mode" } },
    ],
  ] as const) {
    const line = rpc(id, "session/set_mode", { modeId: "plan" });
    const asked = requireAction((await session.onClient(line)).actions);
    expect(asked).toMatchObject({ name: "set_mode", payload: { value: "plan", mode: "plan" } });
    const said = await session.onStream({
      kind: "outcome",
      child: 1,
      seq: 1,
      at: 1,
      receipt: { sender: "editor", id: asked.id, generation: 1, seq: 1, ...receipt },
    });
    expect(parseFrames(said.frames)).toMatchObject([{ id, ...answer }]);
  }
  const now = await session.onClient(rpc("again", "session/new", {}));
  expect(fieldOfFirst(now.frames, "result", "modes")).toMatchObject({ currentModeId: "plan" });
  await session.close();
});

test("an editor that asks before an ACP agent has opened is answered with the modes that agent names", async () => {
  const at = { source: "pipe:acp-own", sessionId: "s", actor: "editor", generation: 1, catalog: ACP_CATALOG };
  const modes = { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }] };
  for (const [payload, told] of [
    [{ status: "ready", session: "n", modes }, modes],
    [{ status: "failed", reason: "sign in first" }, undefined],
  ] as const) {
    const opened = await openTranslator(acpTranslator(), at);
    if (!opened.ok) {
      throw new Error(opened.negotiation.reason);
    }
    const { session } = opened;
    expect((await session.onClient(rpc("early", "session/new", {}))).frames).toEqual([]);
    const { frames } = await session.onStream(factEvent(makeFact("s1", "session", { payload }), 1));
    expect(fieldOfFirst(frames, "result", "sessionId")).toBe("s");
    expect(fieldOfFirst(frames, "result", "modes")).toEqual(told);
    await session.close();
  }
});
