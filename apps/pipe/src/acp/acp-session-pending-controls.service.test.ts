import { expect, test } from "bun:test";
import { createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy } from "./_acp-fake-connection.ts";
import { minimalSessionState } from "./_acp-wakeup-detach-harness.ts";
import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import {
  answerPendingControls,
  noteControlRequest,
  withPendingControls,
} from "./acp-session-pending-controls.service.ts";

/*
 * Desktop control requests a session closes on (`acp-session-pending-controls.service.ts`): the close fallback answers
 * each one once, and a handler that finishes after the fallback does not write a second reply.
 */

function pendingScene(): {
  readonly deps: ReturnType<typeof withPendingControls>;
  readonly state: ReturnType<typeof minimalSessionState>;
  readonly emitted: readonly JsonRecord[];
} {
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: createFakeAgy(async () => ({ kind: "result", result: {} })),
  });
  const emitted: JsonRecord[] = [];
  const deps = withPendingControls({
    ...harness.deps,
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
  });
  return { deps, state: minimalSessionState(deps), emitted };
}

test("the close fallback answers a pending request once and drops the handler's later reply", () => {
  const { deps, state, emitted } = pendingScene();
  noteControlRequest(state, "req-1");
  answerPendingControls(state);
  expect(emitted).toEqual([controlError("req-1", "session closed before the request was answered")]);
  deps.writeLine(controlOk("req-1"));
  expect(emitted).toHaveLength(1);
});

test("a reply written before the close leaves nothing for the fallback to answer", () => {
  const { deps, state, emitted } = pendingScene();
  noteControlRequest(state, "req-1");
  deps.writeLine(controlOk("req-1"));
  answerPendingControls(state);
  expect(emitted).toEqual([controlOk("req-1")]);
});
