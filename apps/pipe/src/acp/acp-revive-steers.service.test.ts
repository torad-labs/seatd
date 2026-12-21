import { expect, test } from "bun:test";
import { resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import { runModel, unexcused } from "./_acp-session-model-exceptions.ts";

/*
 * When `agy` exits mid-turn before drawing any output (#87), the bridge must not resend an opening message `agy`
 * already read or silently drop a steered or joined message that `agy` may have read or held unwatched: the turn
 * ends with an error naming its opener, and only unread watched steers run on the replacement `agy`.
 */

type PromptEvent = Extract<TraceEvent, { readonly kind: "prompt" }>;

function promptsOn(
  trace: Trace,
  launch: number,
): readonly {
  readonly message: string | undefined;
  readonly joined?: readonly string[] | undefined;
}[] {
  return trace
    .filter((event): event is PromptEvent => event.kind === "prompt" && event.launch === launch)
    .map((event) => ({ message: event.message, joined: event.joined }));
}

function endsOf(trace: Trace): readonly { readonly uuid: string | null; readonly isError: boolean }[] {
  return trace
    .filter((event) => event.kind === "frame")
    .map((event) => resultOf(event.line))
    .filter((result) => result !== undefined)
    .map((result) => ({ uuid: result.uuid, isError: result.isError }));
}

test("a picker after EOF during a steer finish waits for detachment and the replacement takes the change", async () => {
  const found = await runModel([
    { kind: "user" },
    { kind: "read", isCut: false },
    { kind: "user" },
    { kind: "finish", end: "end_turn" },
    { kind: "exit" },
    { kind: "effort", level: "medium" },
    { kind: "advance", milliseconds: 1000 },
    { kind: "user" },
  ]);
  expect(unexcused(found)).toEqual([]);
  expect(found.trace).toContainEqual({
    kind: "config",
    launch: 1,
    option: "thought_level",
    value: "medium",
    refusal: undefined,
  });
  expect(promptsOn(found.trace, 1)).toEqual([{ message: "user-4", joined: undefined }]);
  expect(endsOf(found.trace)).toEqual([
    { uuid: "user-1", isError: false },
    { uuid: "user-4", isError: false },
  ]);
});

test("#87: an opener read before a steer and exit is not resent; the unread steer runs next on the new agy", async () => {
  const found = await runModel([
    { kind: "user" },
    { kind: "read", isCut: false },
    { kind: "user" },
    { kind: "exit" },
  ]);

  expect(unexcused(found)).toEqual([]);
  expect(promptsOn(found.trace, 1)).toEqual([{ message: "user-2", joined: undefined }]);
  expect(endsOf(found.trace)).toEqual([
    { uuid: "user-1", isError: true },
    { uuid: "user-2", isError: false },
  ]);
});

test("#87: when both opener and steer were read before exit, the turn errors and neither is resent", async () => {
  const found = await runModel([
    { kind: "user" },
    { kind: "user" },
    { kind: "read", isCut: false },
    { kind: "read", isCut: false },
    { kind: "exit", isPromptFirst: false },
  ]);

  expect(unexcused(found)).toEqual([]);
  expect(promptsOn(found.trace, 1)).toEqual([]);
  expect(endsOf(found.trace)).toEqual([{ uuid: "user-1", isError: true }]);
});

test("#87: when a steer was sent before any read was seen and agy exits, the turn errors and neither is resent", async () => {
  const found = await runModel([{ kind: "user" }, { kind: "user" }, { kind: "exit", isPromptFirst: false }]);

  expect(unexcused(found)).toEqual([]);
  expect(promptsOn(found.trace, 1)).toEqual([]);
  expect(endsOf(found.trace)).toEqual([{ uuid: "user-1", isError: true }]);
});

test("#87: when the opener finishes end_turn before agy exits with a steer (no read seen), neither is resent", async () => {
  const found = await runModel([
    { kind: "user" },
    { kind: "user" },
    { kind: "deliver" },
    { kind: "exit", isPromptFirst: false },
  ]);

  expect(unexcused(found)).toEqual([]);
  expect(promptsOn(found.trace, 1)).toEqual([]);
  expect(endsOf(found.trace)).toEqual([{ uuid: "user-1", isError: true }]);
});

test("#87: when the opener is read and finishes end_turn before agy exits with an unread steer, only the steer runs next", async () => {
  const found = await runModel([
    { kind: "user" },
    { kind: "read", isCut: false },
    { kind: "user" },
    { kind: "deliver" },
    { kind: "exit", isPromptFirst: false },
  ]);

  expect(unexcused(found)).toEqual([]);
  expect(promptsOn(found.trace, 1)).toEqual([{ message: "user-2", joined: undefined }]);
  expect(endsOf(found.trace)).toEqual([
    { uuid: "user-1", isError: true },
    { uuid: "user-2", isError: false },
  ]);
});

test("#87: when a joined prompt was read before exit, the turn errors and neither message is resent", async () => {
  const found = await runModel([
    { kind: "user" },
    { kind: "read", isCut: false },
    { kind: "user" },
    { kind: "user" },
    { kind: "interrupt" },
    { kind: "finish", end: "cancelled" },
    { kind: "read", isCut: false },
    { kind: "read", isCut: false },
    { kind: "read", isCut: false },
    { kind: "exit", isPromptFirst: false },
  ]);

  expect(unexcused(found)).toEqual([]);
  expect(promptsOn(found.trace, 1)).toEqual([]);
  expect(endsOf(found.trace).at(-1)).toEqual({ uuid: "user-2", isError: true });
});
