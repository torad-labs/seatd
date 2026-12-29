import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import { desktopCallScene, mcpReplyLine, parseSentMcp } from "./_pipe-desktop-call-scene.ts";

/*
 * `desktopSetEffort`: the level goes to the seat's own Desktop session, so Desktop keeps it, by the same call the
 * model switch makes. The level is sent as given: Desktop, not seatd, decides which levels it takes.
 */

test("desktopSetEffort calls set_session_effort for the seat's own session, with the level as given", async () => {
  const { control, interceptor, toDesktop } = desktopCallScene();

  const pending = control.execute({
    id: "ctrl-e",
    kind: "desktopSetEffort",
    hostSession: "local_target",
    effort: "high",
  });
  const sent = parseSentMcp(toDesktop[0] ?? "");
  expect(sent.toolName).toBe("set_session_effort");
  expect(sent.toolArgs).toEqual({
    ...wireObject([["session_id", "local_target"]]),
    effort: "high",
  });

  expect(
    interceptor.tryTakeAnswer(
      mcpReplyLine(sent.requestId, {
        jsonrpc: "2.0",
        id: "seatd-set-effort-test",
        result: { content: [{ type: "text", text: "Effort updated for local_target" }] },
      }),
    ),
  ).toBe(true);
  expect(await pending).toEqual({
    id: "ctrl-e",
    ok: true,
    via: "desktop",
    note: "Effort updated for local_target",
  });
  interceptor.stop();
});
