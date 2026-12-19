import { expect, test } from "bun:test";
import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import { resultOf, type TraceEvent } from "./_acp-model-trace.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

test("a retry from before an independent completed turn is not credited as a late steer", async () => {
  const flags = { ...DEFAULT_FLAGS, effort: undefined, agentVariant: "steer_cancelled" as const };
  const base: readonly ModelOp[] = [
    { kind: "user" },
    { kind: "read", isCut: false },
    { kind: "user" },
    { kind: "exit", isPromptFirst: false },
    { kind: "user" },
    { kind: "ask", method: "elicitation/create", isIdReused: false, isUnread: false },
    { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
    { kind: "mode", mode: "dontAsk" },
    { kind: "withdraw", pick: 0 },
    { kind: "finish", end: "failed" },
  ];
  const finish: ModelOp = { kind: "finish", end: "end_turn" };
  const beforeExitIndex = 3;
  const inserted = await runModel(
    [...base.toSpliced(beforeExitIndex, 0, { kind: "user" }), finish, { kind: "user" }, finish],
    flags,
  );
  const last = inserted.trace.findLast(
    (event): event is Extract<TraceEvent, { readonly kind: "user" }> => event.kind === "user",
  )?.uuid;
  if (last === undefined) {
    throw new Error("the run sent no following message");
  }
  const next = inserted.trace.findIndex((event) => event.kind === "user" && event.uuid === last);
  const end =
    inserted.trace.findIndex((event) => event.kind === "frame" && resultOf(event.line)?.uuid === last) + 1;
  const prev = inserted.trace
    .slice(0, next)
    .findLast((event): event is Extract<TraceEvent, { readonly kind: "prompt" }> => event.kind === "prompt");
  if (prev === undefined || end <= next) {
    throw new Error("the following turn was not complete");
  }
  const start = inserted.trace.indexOf(prev);
  const renumber = (event: TraceEvent): TraceEvent => {
    if (
      (event.kind === "prompt" || event.kind === "prompt_end" || event.kind === "read") &&
      event.prompt >= prev.prompt
    ) {
      return { ...event, prompt: 2 * prev.prompt + 1 - event.prompt };
    }
    return event;
  };
  const moved = [
    ...inserted.trace.slice(0, start),
    ...inserted.trace.slice(next, end),
    ...inserted.trace.slice(start, next),
    ...inserted.trace.slice(end),
  ].map(renumber);
  const violations = violationsOf(moved, { isEnd: true });
  const names = unexcused({ trace: moved, violations });
  expect(names.some((name) => name.includes("user-2"))).toBe(true);
  expect(names.some((name) => name.includes("a turn that never ended"))).toBe(true);
});
