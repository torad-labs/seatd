import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { mcpReplyLine, parseSentMcp } from "./_pipe-desktop-call-scene.ts";
import { createPipeControl } from "./pipe-control.service.ts";
import type { DesktopRecord } from "./pipe-desktop.port.ts";
import { createDesktopCalls } from "./pipe-desktop-calls.service.ts";

/*
 * `desktopSetEffort`: the level goes to the seat's own Desktop session, so Desktop keeps it, by the same call the
 * model switch makes. The level is sent as given: Desktop, not seatd, decides which levels it takes.
 */

test("desktopSetEffort calls set_session_effort for the seat's own session, with the level as given", async () => {
  const bridge = pipeBindings.process.desktop.startSession;
  const toDesktop: string[] = [];
  const interceptor = createDesktopCalls({
    writeToDesktop: (line: string): number => toDesktop.push(line),
    uuid: (): string => "u-e",
  });
  const control = createPipeControl({
    desktopMcp: {
      bridge,
      forwardMcp: (serverName: string, message: DesktopRecord, options?: { readonly timeoutMs?: number }) =>
        interceptor.forward(serverName, message, options),
    },
    uuid: (): string => "u-e",
  });

  const pending = control.execute({
    id: "ctrl-e",
    kind: "desktopSetEffort",
    hostSession: "local_target",
    effort: "high",
  });
  const sent = parseSentMcp(toDesktop[0] ?? "");
  expect(sent.toolName).toBe("set_session_effort");
  expect(sent.toolArgs).toEqual({
    ...bridge.wireObject([["session_id", "local_target"]]),
    effort: "high",
  });

  expect(
    interceptor.tryTakeAnswer(
      mcpReplyLine(sent.requestId, {
        jsonrpc: "2.0",
        id: "seatd-set-effort-u-e",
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
